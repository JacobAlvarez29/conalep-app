// =============================================================================
// CONALEP · App del plantel — servidor (todo el backend vive en este archivo)
// =============================================================================
//
// Qué hace: sirve la página (public/index.html) y una API en JSON bajo /api/...
// que lee y escribe en SQL Server.
//
// Recorrido de una petición:
//   navegador → express.json() → auth (¿sesión válida?) → solo(roles) (¿tiene permiso?)
//   → manejador de la ruta: leer...() valida los datos → consulta con parámetros → JSON
//
// Convenciones que se repiten en todo el archivo:
//   · auth / solo(...)      protegen cada ruta. Por área: «ver» = el área y admin; «escribir» = solo el área.
//   · leerXxx(cuerpo)       valida un formulario y devuelve { d } (datos limpios) o { error } (mensaje).
//   · datosXxx(request, d)  pone en la consulta los parámetros @... de esos datos.
//   · fallo(res, e)         error inesperado: lo escribe en la consola y responde 500.
//   · listaConTotal(...)    respuesta de las listas: { filas, total, tope }.
//   · hayColumnas/hayTabla  funcionan aunque falte correr algún script de sql/ (y avisan cuál).
//   · e.number              código de error de SQL Server: 2627/2601 = repetido, 547 = llave o
//                           restricción CHECK, 208 = no existe la tabla, 241/242/8114 = fecha mal.
//
// Secciones, en orden (busca «----------» para saltar de una a otra):
//   configuración · cuentas desactivadas · seguridad · listas con tope · columnas de los scripts ·
//   límite de intentos · login · usuarios · panel del admin · mi contraseña · respaldos · alumnos ·
//   importar alumnos · bitácora · pagos de alumnos · catálogo de conceptos · gastos del plantel ·
//   promoción · cursos de Office · agenda de Ofimática · certificados · asistencias (materias,
//   días sin clase, pase de lista, consultas) · actividades por área · listas de Vinculación,
//   Desarrollo del Estudiante y Mantenimiento · arranque
// =============================================================================
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });   // la del proyecto, aunque se arranque desde otra carpeta
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { sql, poolPromise } = require("./db");
const { ROLES, USUARIO_RE, MSG_USUARIO, errorContrasena } = require("./reglas-cuentas");

// JWT_SECRET firma los tokens de sesión: sin él cualquiera podría fabricarlos, así que no se arranca.
if (!process.env.JWT_SECRET) {
  console.error('Falta JWT_SECRET en el archivo .env');
  process.exit(1);
}

//
// /* ---------- Configuración de Express ---------- */
// El orden de los app.use importa: cada petición pasa por ellos de arriba hacia abajo.
const app = express();
// En Azure App Service (que define WEBSITE_SITE_NAME) las peticiones llegan a través de un intermediario de Azure: sin esto
// todos los visitantes parecerían el mismo equipo y los intentos fallidos de uno bloquearían a los demás. En la red del
// plantel no hay intermediario y no se hace caso de X-Forwarded-For, que cualquiera puede inventar.
if (process.env.WEBSITE_SITE_NAME) app.set("trust proxy", 1);
// La importación de alumnos manda cientos de filas en un solo JSON: para esa ruta el límite es de 2 MB (el normal es 100 kb).
// Va ANTES del express.json() general, que se salta lo que ya fue leído. Antes de leer nada se comprueba la sesión
// (auth y solo son funciones: se pueden usar aquí), así solo un administrador con sesión vigente puede hacer que el
// servidor lea hasta 2 MB; cualquier otra persona recibe el 401 o el 403 sin que se lea el cuerpo.
app.use("/api/alumnos/importar", auth, solo("admin"), express.json({ limit: "2mb" }));
app.use(express.json());
// La página: todo lo que está en public/ se entrega tal cual (index.html es la aplicación completa).
app.use(express.static(path.join(__dirname, "public")));

// Librerías que usa la página (PDF, Excel y la letra Manrope): se instalan con npm (package.json) y el servidor las sirve en
// /vendor, así la app funciona aunque el plantel no tenga internet. Si faltan, el arranque lo avisa (hay que correr npm install).
const LIBRERIAS = {
  "jspdf.umd.min.js": "jspdf/dist/jspdf.umd.min.js",
  "jspdf.plugin.autotable.min.js": "jspdf-autotable/dist/jspdf.plugin.autotable.min.js",
  "xlsx.full.min.js": "xlsx/dist/xlsx.full.min.js",
  "manrope/index.css": "@fontsource-variable/manrope/index.css",
};
for (const [nombre, archivo] of Object.entries(LIBRERIAS)) {
  const ruta = path.join(__dirname, "node_modules", archivo);
  app.get("/vendor/" + nombre, (req, res) => res.sendFile(ruta, { maxAge: "1d" }, (e) => {
    if (e && !res.headersSent) res.status(404).type("text/plain").send("Falta la librería: ejecuta npm install en el servidor.");
  }));
}
// Los archivos de la letra que pide manrope/index.css (./files/...).
app.use("/vendor/manrope/files", express.static(path.join(__dirname, "node_modules", "@fontsource-variable", "manrope", "files"),
  { maxAge: "7d", fallthrough: false }));

// «Cancelado» (sql/16-pagos-cuentas.sql): un pago capturado por error. No cuenta en totales ni adeudos y sigue en la bitácora.
const ESTADOS = ["Pagado", "Pendiente", "Cancelado"];

/* ---------- Cuentas desactivadas ---------- */
// Una cuenta se desactiva de dos formas, y el servidor respeta las dos:
//  · la columna usuarios.activo (pantalla «Usuarios» y rutas /api/usuarios);
//  · una "!" al principio de la contraseña cifrada que está guardada (igual que "usermod -L" en Linux), que es como la
//    pestaña «Profesores» desactivaba cuentas desde antes de que existiera la columna. Un hash de bcrypt nunca empieza
//    con "!", así que con una cuenta desactivada el login nunca coincide con una contraseña falsa, y al activarla se
//    quita el "!" y la contraseña de siempre vuelve a funcionar. Las cuentas que ya estaban así siguen desactivadas.
// Una cuenta solo está activa si NO está desactivada de ninguna de las dos formas. Y al activar o desactivar desde
// cualquiera de las dos pantallas se dejan las dos marcas iguales (SQL_MARCA_SEGUN_ACTIVA), para que cada pantalla
// vea lo mismo que hizo la otra.
const MARCA_DESACTIVADA = "!";
// ¿El hash guardado trae la marca de cuenta desactivada?
const cuentaDesactivada = (hash) => String(hash || "").startsWith(MARCA_DESACTIVADA);
// El hash de bcrypt sin la marca: es el que se compara con la contraseña escrita.
const hashReal = (hash) =>
  cuentaDesactivada(hash) ? String(hash).slice(MARCA_DESACTIVADA.length) : String(hash || "");
// "Huella" de la contraseña: viaja dentro del token de cada cuenta. Si se cambia la contraseña la huella cambia y las
// sesiones que la cuenta tenía abiertas dejan de valer. Con HMAC no se puede deducir el hash.
const huellaContrasena = (hash) =>
  crypto.createHmac("sha256", process.env.JWT_SECRET).update(hashReal(hash)).digest("hex").slice(0, 16);

// "fila" = lo que trae la base de esa cuenta (activo y contrasena_hash).
const cuentaActiva = (fila) => !!fila && !!fila.activo && !cuentaDesactivada(fila.contrasena_hash);
// Los mismos criterios como fragmentos fijos de SQL (sin datos del usuario) para consultar y cambiar la tabla usuarios.
const SQL_CUENTA_ACTIVA = "activo = 1 AND LEFT(contrasena_hash, 1) <> '!'";
const SQL_CUENTA_INACTIVA = "(activo = 0 OR LEFT(contrasena_hash, 1) = '!')";
// Deja la "!" de la contraseña según el estado que se pide en el parámetro @activa (bit): la quita al activar y la
// pone al desactivar. Pedir el estado en el que la cuenta ya está no cambia nada (las marcas no se acumulan).
const SQL_MARCA_SEGUN_ACTIVA = `CASE
                WHEN @activa = 1 AND LEFT(contrasena_hash, 1) = '!' THEN SUBSTRING(contrasena_hash, 2, 200)
                WHEN @activa = 0 AND LEFT(contrasena_hash, 1) <> '!' THEN '!' + contrasena_hash
                ELSE contrasena_hash
              END`;

// ¿Sigue valiendo esta sesión? El token trae la huella de la contraseña con la que se inició sesión: si ya no coincide
// con la que tiene la cuenta (se la cambiaron), esa sesión deja de valer. Vale para todos los roles.
const sesionVigente = (datosToken, fila) => datosToken.fp === huellaContrasena(fila.contrasena_hash);

/* ---------- Seguridad ---------- */
// Los roles (ROLES) y las reglas de usuario y contraseña están en reglas-cuentas.js, compartidas con crear-usuario.js.
// La tabla usuarios solo acepta los roles de su restricción CK_usuarios_rol. Si falta alguno de la lista de arriba, SQL
// Server responde con el error 547 al crear la cuenta o cambiarle el rol; sql/11-usuarios-respaldos.sql los agrega todos.
const MSG_ROL_NO_ACEPTADO =
  "La base de datos todavía no acepta ese rol. Ejecuta sql/11-usuarios-respaldos.sql en SSMS (como sa, completo: Ctrl+A y F5).";

// Middleware de sesión: va en toda ruta protegida. Lee el token «Authorization: Bearer ...», comprueba
// la cuenta en la base y deja en req.user = { id, usuario, rol } para el resto de la ruta.
// Responde 401 si la sesión no sirve y 403 si antes hay que cambiar la contraseña temporal.
async function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  const sesionTerminada = () =>
    res.status(401).json({ error: "Tu sesión terminó. Inicia sesión otra vez." });
  let datos;
  try {
    datos = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return sesionTerminada();
  }
  // El token solo dice quién es. El resto se revisa en la base en cada petición, para que desactivar una cuenta,
  // cambiarle el rol o cambiarle la contraseña surta efecto de inmediato, también en la sesión que ya tenga abierta.
  // El rol que vale es el de la base, no el que trae el token.
  try {
    const pool = await poolPromise;
    const conTemporal = await hayCambiarContrasena(pool);
    const r = await pool
      .request()
      .input("id", sql.Int, Number(datos.id))
      .query(`SELECT usuario, rol, activo, contrasena_hash, ${conTemporal ? "cambiar_contrasena" : "CAST(0 AS bit) AS cambiar_contrasena"}
              FROM usuarios WHERE id = @id`);
    const u = r.recordset[0];
    if (!u) return sesionTerminada();   // la cuenta ya no existe
    if (!cuentaActiva(u)) {
      return res.status(401).json({ error: "Tu cuenta está desactivada. Habla con el administrador." });
    }
    // Los tokens traen la huella de la contraseña (ver el login): si la cambiaron, la sesión termina.
    if (!sesionVigente(datos, u)) return sesionTerminada();
    // Contraseña temporal (la puso el admin): hasta cambiarla, solo se puede usar «Mi contraseña».
    if (u.cambiar_contrasena && req.path !== "/api/mi-contrasena") {
      return res.status(403).json({ error: "Antes de seguir, cambia la contraseña temporal que te dio el administrador.", cambiar_contrasena: true });
    }
    req.user = { id: datos.id, usuario: u.usuario, rol: u.rol };
    next();
  } catch (e) {
    fallo(res, e);
  }
}

// Middleware de permisos: deja pasar solo a los roles indicados. Va siempre después de auth.
// Ejemplo: app.get("/api/x", auth, solo("admin", "cajas"), ...)
function solo(...roles) {
  return (req, res, next) =>
    roles.includes(req.user.rol)
      ? next()
      : res.status(403).json({ error: "No tienes permiso para esta sección." });
}

// Error que no se esperaba: el detalle queda en la consola del servidor y al navegador solo le llega un
// mensaje general (no se muestran datos internos).
function fallo(res, e) {
  console.error(e);
  res.status(500).json({ error: "Error del servidor. Revisa la consola." });
}

/* ---------- Listas con tope ---------- */
// Las listas (pagos y su bitácora, alumnos, promoción, cursos, agenda, certificados, actividades, días sin clase y pases
// de lista registrados) traen como máximo TOPE_LISTA renglones, siempre los más
// recientes, y cada consulta agrega «COUNT(*) OVER() AS total_filas» (se calcula antes del TOP: es el total sin tope).
// Se responde { filas, total, tope } para que la pantalla avise cuando no se muestra todo, en lugar de cortar en silencio.
const TOPE_LISTA = 1000;
// Las búsquedas por nombre, concepto o área no distinguen acentos ni mayúsculas: «Garcia» encuentra a «García».
// Es un fragmento fijo de SQL (sin datos del usuario) que se pone después de la columna.
const SIN_ACENTOS = "COLLATE Latin1_General_CI_AI";
// Convierte el resultado de una consulta con total_filas en { filas, total, tope } (y quita esa columna).
function listaConTotal(recordset) {
  const total = recordset.length ? recordset[0].total_filas : 0;
  return { filas: recordset.map(({ total_filas, ...f }) => f), total, tope: TOPE_LISTA };
}

/* ---------- Columnas que agregan los scripts ---------- */
// Algunas funciones necesitan columnas que crea un script de sql/ (la cuenta de la app no puede cambiar tablas). Mientras
// el script no se ejecute, esas funciones se saltan y todo lo demás sigue igual. Solo se recuerda el «sí»: si el script se
// ejecuta con el servidor encendido, se nota en la siguiente petición. Tabla y columnas son textos fijos del código.
const columnasListas = new Set();
// ¿La tabla ya tiene todas estas columnas? Devuelve true o false.
async function hayColumnas(pool, tabla, columnas) {
  const clave = tabla + ":" + columnas.join(",");
  if (columnasListas.has(clave)) return true;
  const falta = columnas.map((c) => `COL_LENGTH('dbo.${tabla}', '${c}') IS NULL`).join(" OR ");
  const r = await pool.request().query(`SELECT CASE WHEN ${falta} THEN 0 ELSE 1 END AS existe`);
  if (r.recordset[0].existe) columnasListas.add(clave);
  return !!r.recordset[0].existe;
}
// Rastro de cambios de sql/12-rastro-cambios.sql.
const COLS_RASTRO_CURSOS = ["pago_cambio_por", "pago_cambio_el", "concluyo_cambio_por", "concluyo_cambio_el"];
const COLS_RASTRO_PASES = ["corregido_por", "corregido_el"];
const MSG_FALTA_RASTRO = "Falta el rastro de cambios de cursos y pases de lista. Ejecuta sql/12-rastro-cambios.sql en SSMS.";
// Igual que hayColumnas, para las tablas nuevas de un script. El nombre es siempre un texto fijo del código.
const tablasListas = new Set();
async function hayTabla(pool, tabla) {
  if (tablasListas.has(tabla)) return true;
  const r = await pool.request().query(`SELECT CASE WHEN OBJECT_ID('dbo.${tabla}') IS NULL THEN 0 ELSE 1 END AS existe`);
  if (r.recordset[0].existe) tablasListas.add(tabla);
  return !!r.recordset[0].existe;
}
// Contraseña temporal (la puso el admin y hay que cambiarla al entrar) de sql/16-pagos-cuentas.sql.
const hayCambiarContrasena = (pool) => hayColumnas(pool, "usuarios", ["cambiar_contrasena"]);
// Cuando el admin pone una contraseña (cuenta nueva o restablecida), por defecto es temporal: la persona la cambia al
// entrar. body.temporal === false la deja como definitiva. Sin la columna no se marca nada. Devuelve los fragmentos fijos
// de SQL para el INSERT (col, val) o el UPDATE (set) y una función que agrega el parámetro @temp.
async function temporal(pool, body) {
  const con = await hayCambiarContrasena(pool);
  const temp = body?.temporal !== false;
  return {
    col: con ? ", cambiar_contrasena" : "", val: con ? ", @temp" : "", set: con ? ", cambiar_contrasena = @temp" : "",
    input: (rq) => (con ? rq.input("temp", sql.Bit, temp) : rq),
  };
}
// Agenda de Ofimática y certificados de sql/14-ofimatica-certificados.sql.
const MSG_FALTA_OFIMATICA = "Falta la agenda de Ofimática en la base de datos. Ejecuta sql/14-ofimatica-certificados.sql en SSMS.";
const MSG_FALTA_CERTIFICADOS = "Faltan los certificados en la base de datos. Ejecuta sql/14-ofimatica-certificados.sql en SSMS.";

/* ---------- Límite de intentos de inicio de sesión ---------- */
// Después de INTENTOS_USUARIO contraseñas incorrectas para un mismo usuario desde un mismo equipo (o INTENTOS_EQUIPO en
// total desde un equipo), ese equipo tiene que esperar a que pase la ventana de VENTANA_MIN minutos desde el primer fallo.
// Se guarda en memoria: al reiniciar el servidor se olvida, lo cual está bien para frenar a quien prueba contraseñas.
const INTENTOS_USUARIO = 5;
const INTENTOS_EQUIPO = 20;
const VENTANA_MIN = 15;
const fallosLogin = new Map();   // clave → { n, desde }
// Fallos vigentes de una clave (equipo, equipo+usuario o cambio de contraseña) como { n, desde }, o null.
// De paso borra los que ya vencieron.
function fallosDe(clave) {
  const f = fallosLogin.get(clave);
  if (f && Date.now() - f.desde > VENTANA_MIN * 60000) { fallosLogin.delete(clave); return null; }
  return f || null;
}
// Suma un intento fallido a esa clave.
function anotarFallo(clave) {
  const f = fallosDe(clave) || { n: 0, desde: Date.now() };
  f.n += 1;
  fallosLogin.set(clave, f);
}
// Limpieza periódica de las ventanas vencidas (unref: no impide que el proceso termine).
setInterval(() => { for (const k of fallosLogin.keys()) fallosDe(k); }, 10 * 60000).unref();
// IP del equipo que hace la petición. Azure le agrega el puerto de origen («203.0.113.5:51234»), que cambia entre conexiones:
// se quita, o un mismo equipo contaría como varios distintos.
function ipEquipo(req) {
  const ip = String(req.ip || req.socket.remoteAddress || "");
  const m = ip.match(/^\[(.+)\](?::\d+)?$/) || ip.match(/^(\d+\.\d+\.\d+\.\d+):\d+$/);
  return m ? m[1] : ip;
}

/* ---------- Login ---------- */
// POST /api/login · sin sesión · { usuario, contrasena }
// Pasos: 1) revisa que no esté bloqueado, 2) compara la contraseña con bcrypt, 3) revisa que la cuenta
// esté activa y 4) responde { token, usuario, rol, cambiar_contrasena }. El token dura 8 horas.
app.post("/api/login", async (req, res) => {
  const { usuario, contrasena } = req.body || {};
  if (!usuario || !contrasena) {
    return res.status(400).json({ error: "Escribe tu usuario y contraseña." });
  }
  const equipo = "e:" + ipEquipo(req);
  const deUsuario = equipo + "|u:" + String(usuario).trim().toLowerCase().slice(0, 50);
  const bloqueo = [[deUsuario, INTENTOS_USUARIO], [equipo, INTENTOS_EQUIPO]]
    .map(([k, max]) => { const f = fallosDe(k); return f && f.n >= max ? f : null; })
    .find(Boolean);
  if (bloqueo) {
    const min = Math.max(1, Math.ceil((bloqueo.desde + VENTANA_MIN * 60000 - Date.now()) / 60000));
    return res.status(429).json({ error: `Demasiados intentos fallidos. Espera ${min} minuto${min === 1 ? "" : "s"} e inténtalo de nuevo.` });
  }
  try {
    const pool = await poolPromise;
    const r = await pool
      .request()
      .input("u", sql.NVarChar(50), String(usuario))
      .query(`SELECT id, usuario, contrasena_hash, rol, activo,
                     ${(await hayCambiarContrasena(pool)) ? "cambiar_contrasena" : "CAST(0 AS bit) AS cambiar_contrasena"}
              FROM usuarios WHERE usuario = @u`);
    const fila = r.recordset[0];
    // Se compara contra el hash "real" (sin la marca de cuenta desactivada).
    const ok = fila && (await bcrypt.compare(String(contrasena), hashReal(fila.contrasena_hash)));
    if (!ok) {
      anotarFallo(deUsuario);
      anotarFallo(equipo);
      return res.status(401).json({ error: "Usuario o contraseña incorrectos." });
    }
    fallosLogin.delete(deUsuario);
    // Solo avisa que la cuenta está desactivada a quien escribió la contraseña correcta.
    if (!cuentaActiva(fila)) {
      return res.status(403).json({ error: "Tu cuenta está desactivada. Pide al administrador que la active." });
    }

    const datosToken = { id: fila.id, usuario: fila.usuario, rol: fila.rol, fp: huellaContrasena(fila.contrasena_hash) };
    const token = jwt.sign(datosToken, process.env.JWT_SECRET, { expiresIn: "8h" });
    res.json({ token, usuario: fila.usuario, rol: fila.rol, cambiar_contrasena: !!fila.cambiar_contrasena });
  } catch (e) {
    fallo(res, e);
  }
});

/* ---------- Usuarios (solo admin) ---------- */
// El admin ve todas las cuentas, crea cuentas de cualquier rol, cambia el rol de una cuenta, la activa o la desactiva
// y le cambia la contraseña. Las cuentas de profesor también se manejan desde la pestaña «Profesores» (asistencias):
// las dos pantallas desactivan cuentas de la misma forma (ver «Cuentas desactivadas») y usan la misma regla de contraseña.
// Valida una contraseña nueva: { p } si cumple las reglas o { error } con el motivo.
function leerContrasena(c) {
  const p = String(c ?? "");
  const mala = errorContrasena(p);   // la misma regla que en las cuentas de profesor
  return mala ? { error: mala } : { p };
}

// Cuántos administradores activos hay sin contar a excluirId (para no dejar el sistema sin ninguno).
async function adminsActivos(pool, excluirId = 0) {
  const r = await pool
    .request()
    .input("id", sql.Int, excluirId)
    .query(`SELECT COUNT(*) AS n FROM usuarios WHERE rol = 'admin' AND ${SQL_CUENTA_ACTIVA} AND id <> @id`);
  return r.recordset[0].n;
}

// GET /api/usuarios · admin → { roles, usuarios: [{ id, usuario, rol, activo }] }
app.get("/api/usuarios", auth, solo("admin"), async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().query("SELECT id, usuario, rol, activo, contrasena_hash FROM usuarios ORDER BY usuario");
    // "activo" cuenta también la "!" de las cuentas desactivadas desde «Profesores». La contraseña cifrada no sale del servidor.
    const usuarios = r.recordset
      .map((x) => ({ id: x.id, usuario: x.usuario, rol: x.rol, activo: cuentaActiva(x) }))
      .sort((a, b) => Number(b.activo) - Number(a.activo));   // primero las activas; dentro de cada grupo sigue el orden por usuario
    res.json({ roles: ROLES, usuarios });
  } catch (e) {
    fallo(res, e);
  }
});

// POST /api/usuarios · admin · { usuario, contrasena, rol, temporal? } → crea una cuenta.
app.post("/api/usuarios", auth, solo("admin"), async (req, res) => {
  const usuario = String(req.body?.usuario ?? "").trim();
  const rol = String(req.body?.rol ?? "");
  const c = leerContrasena(req.body?.contrasena);
  if (!USUARIO_RE.test(usuario)) return res.status(400).json({ error: MSG_USUARIO });
  if (!ROLES.includes(rol)) return res.status(400).json({ error: "Elige un rol válido." });
  if (c.error) return res.status(400).json({ error: c.error });
  try {
    const hash = await bcrypt.hash(c.p, 10);
    const pool = await poolPromise;
    const t = await temporal(pool, req.body);
    await t.input(pool
      .request()
      .input("u", sql.NVarChar(50), usuario)
      .input("h", sql.NVarChar(200), hash)
      .input("r", sql.NVarChar(30), rol))
      .query(`INSERT INTO usuarios (usuario, contrasena_hash, rol, activo${t.col}) VALUES (@u, @h, @r, 1${t.val})`);
    res.status(201).json({ ok: true });
  } catch (e) {
    if (e.number === 2627 || e.number === 2601) return res.status(409).json({ error: "Ese usuario ya existe." });
    if (e.number === 547) return res.status(400).json({ error: MSG_ROL_NO_ACEPTADO });
    fallo(res, e);
  }
});

// PUT /api/usuarios/:id · admin · { rol, activo } → cambia el rol y activa o desactiva la cuenta.
app.put("/api/usuarios/:id", auth, solo("admin"), async (req, res) => {
  const id = Number(req.params.id);
  const rol = String(req.body?.rol ?? "");
  const activo = req.body?.activo;
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Usuario no válido." });
  if (!ROLES.includes(rol)) return res.status(400).json({ error: "Elige un rol válido." });
  // Se pide siempre: si faltara y se tomara como «desactivada», una llamada incompleta dejaría a alguien sin acceso.
  if (typeof activo !== "boolean") return res.status(400).json({ error: "Indica si la cuenta debe quedar activa o desactivada." });
  try {
    const pool = await poolPromise;
    const act = await pool.request().input("id", sql.Int, id)
      .query(`SELECT usuario, rol, activo, contrasena_hash,
                     (SELECT COUNT(*) FROM materias WHERE profesor_id = @id) AS materias
              FROM usuarios WHERE id = @id`);
    const u = act.recordset[0];
    if (!u) return res.status(404).json({ error: "No se encontró el usuario." });

    const dejaDeSerAdminActivo = u.rol === "admin" && cuentaActiva(u) && (rol !== "admin" || !activo);
    if (dejaDeSerAdminActivo) {
      if (id === req.user.id) {
        return res.status(400).json({ error: "No puedes quitarte el acceso de administrador a ti mismo." });
      }
      if ((await adminsActivos(pool, id)) === 0) {
        return res.status(400).json({ error: "Debe quedar al menos un administrador activo." });
      }
    }
    // Un profesor con materias asignadas no puede pasar a otro rol: sus materias se quedarían con una cuenta que ya no
    // puede pasar lista. Primero hay que asignarlas a otro profesor (igual que para eliminar su cuenta).
    if (u.rol === "profesor" && rol !== "profesor" && u.materias) {
      return res.status(400).json({ error: msgProfesorConMaterias(u.usuario, u.materias, "cambiar el rol de") });
    }
    // La misma condición va dentro del UPDATE, por si justo ahora le asignaron una materia.
    const r = await pool
      .request()
      .input("id", sql.Int, id)
      .input("r", sql.NVarChar(30), rol)
      .input("activa", sql.Bit, activo)
      .query(`UPDATE usuarios
              SET rol = @r, activo = @activa, contrasena_hash = ${SQL_MARCA_SEGUN_ACTIVA}
              WHERE id = @id
                AND (rol <> 'profesor' OR @r = 'profesor' OR NOT EXISTS (SELECT 1 FROM materias WHERE profesor_id = @id))`);
    if (!r.rowsAffected[0]) {
      return res.status(409).json({ error: "La cuenta cambió mientras se guardaba (le asignaron una materia). Actualiza la lista e inténtalo otra vez." });
    }
    res.json({ ok: true });
  } catch (e) {
    if (e.number === 547) return res.status(400).json({ error: MSG_ROL_NO_ACEPTADO });
    fallo(res, e);
  }
});

// POST /api/usuarios/:id/contrasena · admin · { contrasena, temporal? } → restablece la contraseña.
app.post("/api/usuarios/:id/contrasena", auth, solo("admin"), async (req, res) => {
  const id = Number(req.params.id);
  const c = leerContrasena(req.body?.contrasena);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Usuario no válido." });
  if (c.error) return res.status(400).json({ error: c.error });
  try {
    const hash = await bcrypt.hash(c.p, 10);
    const pool = await poolPromise;
    // Si el admin restablece su propia contraseña aquí, no tiene caso pedirle que la cambie otra vez.
    const t = await temporal(pool, id === req.user.id ? { temporal: false } : req.body);
    const r = await t.input(pool
      .request()
      .input("id", sql.Int, id)
      .input("h", sql.NVarChar(200), hash))
      .query(`UPDATE usuarios
              SET contrasena_hash = CASE WHEN LEFT(contrasena_hash, 1) = '!' THEN '!' + @h ELSE @h END${t.set}
              WHERE id = @id`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró el usuario." });
    res.json({ ok: true });
  } catch (e) {
    fallo(res, e);
  }
});

// DELETE /api/usuarios/:id · admin
// Eliminar una cuenta desactivada (la lógica está en eliminarCuenta(), en la sección de asistencias).
app.delete("/api/usuarios/:id", auth, solo("admin"), (req, res) => eliminarCuenta(req, res, false));

/* ---------- Panel del admin ---------- */
// Lo que el admin ve al entrar: pagos pendientes, lo cobrado en el mes, pases de lista atrasados, sesiones de Ofimática sin
// marcar, lo pendiente de Vinculación, Desarrollo del Estudiante y Mantenimiento (contarAvisos), el último respaldo y lo
// que le falta a la instalación. Cada parte que falla (por ejemplo, un script sin ejecutar)
// llega en null y la pantalla la omite: el resto del panel se muestra igual.
const DIAS_PASES_ATRASADOS = 14;

// Clases ya pasadas sin pase de lista en los últimos «dias» días, por materia activa. Usa la misma regla que el
// calendario del profesor (estadoDia); la clase de hoy cuenta cuando ya terminó su horario.
// profesorId = null revisa las materias de todos (panel del admin); con un id, solo las de ese profesor.
// Devuelve { dias, total, materias: [{ id, nombre, grupo, profesor, fechas }], hoyClases, sinClaseHoy }.
async function pasesAtrasados(pool, dias, profesorId = null) {
  const hoy = hoyISO();
  const desde = sumarDias(hoy, -(dias - 1));
  const ahora = new Date().toTimeString().slice(0, 5);
  const rango = (rq) => rq.input("desde", sql.VarChar(10), desde).input("hasta", sql.VarChar(10), hoy);
  // m = materias activas · h = horarios · d = días sin clase · s = pases ya guardados en el rango
  const [m, h, d, s] = await Promise.all([
    pool.request().input("pid", sql.Int, profesorId)
      .query(`SELECT m.id, m.nombre, m.grupo, u.usuario AS profesor,
                     CONVERT(varchar(10), m.fecha_inicio, 23) AS fecha_inicio
              FROM materias m LEFT JOIN usuarios u ON u.id = m.profesor_id
              WHERE m.activa = 1 AND (@pid IS NULL OR m.profesor_id = @pid)`),
    pool.request().query(`SELECT materia_id, dia_semana, CONVERT(varchar(5), hora_inicio, 108) AS inicio,
                                 CONVERT(varchar(5), hora_fin, 108) AS fin
                          FROM horarios`),
    rango(pool.request()).query(`SELECT CONVERT(varchar(10), fecha, 23) AS fecha, motivo FROM dias_sin_clase
                                 WHERE fecha BETWEEN CONVERT(date, @desde, 23) AND CONVERT(date, @hasta, 23)`),
    rango(pool.request()).query(`SELECT materia_id, CONVERT(varchar(10), fecha, 23) AS fecha FROM lista_sesiones
                                 WHERE fecha BETWEEN CONVERT(date, @desde, 23) AND CONVERT(date, @hasta, 23)`),
  ]);
  // Se agrupa todo en memoria para no volver a consultar la base dentro de los ciclos.
  const sinClase = new Map(d.recordset.map((x) => [x.fecha, x.motivo]));
  const horarios = new Map();
  for (const x of h.recordset) {
    if (!horarios.has(x.materia_id)) horarios.set(x.materia_id, new Map());
    horarios.get(x.materia_id).set(x.dia_semana, { inicio: x.inicio, fin: x.fin });
  }
  const pases = new Map();
  for (const x of s.recordset) {
    if (!pases.has(x.materia_id)) pases.set(x.materia_id, new Set());
    pases.get(x.materia_id).add(x.fecha);
  }
  // Fechas pendientes de cada materia, de la más antigua a la de hoy.
  const materias = [];
  for (const mat of m.recordset) {
    const ctx = { horario: horarios.get(mat.id) || new Map(), sinClase, sesiones: pases.get(mat.id) || new Set(),
                  inicio: mat.fecha_inicio, hoy };
    const fechas = [];
    for (let f = desde; f <= hoy; f = sumarDias(f, 1)) {
      const e = estadoDia(f, ctx);
      if (e.estado === "pendiente" && (f < hoy || e.horario.fin <= ahora)) fechas.push(f);
    }
    if (fechas.length) materias.push({ id: mat.id, nombre: mat.nombre, grupo: mat.grupo, profesor: mat.profesor, fechas });
  }
  materias.sort((a, b) => b.fechas.length - a.fechas.length || a.grupo.localeCompare(b.grupo) || a.nombre.localeCompare(b.nombre));
  // Las clases de hoy de cada materia (para «Agenda del día» del profesor): hecha, por pasar lista o más tarde.
  const hoyClases = [];
  for (const mat of m.recordset) {
    const e = estadoDia(hoy, { horario: horarios.get(mat.id) || new Map(), sinClase, sesiones: pases.get(mat.id) || new Set(),
                               inicio: mat.fecha_inicio, hoy });
    if (e.estado === "sin_clase" || !e.horario) continue;
    hoyClases.push({ id: mat.id, nombre: mat.nombre, grupo: mat.grupo, inicio: e.horario.inicio, fin: e.horario.fin,
                     estado: e.estado === "registrada" ? "hecho" : e.horario.inicio <= ahora ? "pendiente" : "mas_tarde" });
  }
  hoyClases.sort((a, b) => a.inicio.localeCompare(b.inicio));
  return { dias, total: materias.reduce((n, x) => n + x.fechas.length, 0), materias, hoyClases, sinClaseHoy: sinClase.get(hoy) || null };
}

// Cada parte por separado: si una falla, se anota en la consola y esa parte llega en null.
async function partePanel(nombre, trabajo) {
  try {
    return await trabajo();
  } catch (e) {
    console.error(`Panel del admin (${nombre}):`, e.message);
    return null;
  }
}

// GET /api/panel · admin → { hoy, pagos, pases, ofimatica, areas, respaldo, sistema }
// Las seis partes se consultan a la vez; cada una llega en null si no se pudo obtener.
app.get("/api/panel", auth, solo("admin"), async (req, res) => {
  try {
    const pool = await poolPromise;
    const hoy = hoyISO();
    const [pagos, pases, ofimatica, areas, respaldo, sistema] = await Promise.all([
      partePanel("pagos", async () => {
        const activos = soloActivosSql(await hayEstatus(pool));
        // «Cobrado este mes» va del día 1 a hoy, como la lista que abre esa cifra: un pago con fecha futura no cuenta todavía.
        const r = await pool.request().input("mes", sql.VarChar(10), hoy.slice(0, 8) + "01")
          .input("hoy", sql.VarChar(10), hoy).query(`
          SELECT (SELECT COUNT(*) FROM pagos_alumnos WHERE estado = 'Pendiente') AS alumnos_n,
                 (SELECT ISNULL(SUM(monto), 0) FROM pagos_alumnos WHERE estado = 'Pendiente') AS alumnos_monto,
                 (SELECT COUNT(DISTINCT matricula) FROM pagos_alumnos WHERE estado = 'Pendiente') AS alumnos_con_adeudo,
                 (SELECT ISNULL(SUM(monto), 0) FROM pagos_alumnos
                  WHERE estado = 'Pagado' AND fecha >= CONVERT(date, @mes, 23) AND fecha <= CONVERT(date, @hoy, 23)) AS cobrado_mes,
                 (SELECT COUNT(*) FROM gastos_plantel WHERE estado = 'Pendiente') AS plantel_n,
                 (SELECT ISNULL(SUM(monto), 0) FROM gastos_plantel WHERE estado = 'Pendiente') AS plantel_monto,
                 (SELECT COUNT(*) FROM alumnos WHERE 1 = 1${activos}) AS alumnos_activos`);
        const x = r.recordset[0];
        return {
          alumnos: { n: x.alumnos_n, monto: Number(x.alumnos_monto), alumnos: x.alumnos_con_adeudo },
          plantel: { n: x.plantel_n, monto: Number(x.plantel_monto) },
          cobrado_mes: Number(x.cobrado_mes),
          alumnos_activos: x.alumnos_activos,
        };
      }),
      partePanel("pases", () => pasesAtrasados(pool, DIAS_PASES_ATRASADOS)),
      partePanel("ofimática", async () => {
        if (!(await hayTabla(pool, "curso_sesiones"))) return null;
        const r = await pool.request().input("hoy", sql.VarChar(10), hoy).query(`
          SELECT COUNT(CASE WHEN fecha < CONVERT(date, @hoy, 23) THEN 1 END) AS sin_marcar,
                 COUNT(CASE WHEN fecha = CONVERT(date, @hoy, 23) THEN 1 END) AS hoy
          FROM curso_sesiones WHERE estado = 'Programada'`);
        return r.recordset[0];
      }),
      partePanel("áreas", () => contarAvisos(pool, LISTAS_AREA)),
      partePanel("respaldo", () => estadoRespaldo()),
      partePanel("sistema", () => revisarSistema(pool)),
    ]);
    res.json({ hoy, pagos, pases, ofimatica, areas, respaldo, sistema });
  } catch (e) {
    fallo(res, e);
  }
});

/* ---------- Mi contraseña (cualquier cuenta) ---------- */
// Cada quien cambia su propia contraseña desde el botón «Mi contraseña» de la barra de arriba. Se pide la actual (así nadie
// la cambia con una sesión que alguien dejó abierta) y se responde un token nuevo: el de antes deja de valer porque la
// huella de la contraseña cambia, y con él se cierran las demás sesiones de la cuenta. Tras varios intentos con la
// contraseña actual equivocada se bloquea un rato, igual que el login.
// POST /api/mi-contrasena · cualquier rol · { actual, nueva } → { ok, token }
app.post("/api/mi-contrasena", auth, solo(...ROLES), async (req, res) => {
  const actual = String(req.body?.actual ?? "");
  const c = leerContrasena(req.body?.nueva);
  if (!actual) return res.status(400).json({ error: "Escribe tu contraseña actual." });
  if (c.error) return res.status(400).json({ error: c.error });
  if (c.p === actual) return res.status(400).json({ error: "La contraseña nueva debe ser distinta de la actual." });
  const clave = "cambio:" + req.user.id;
  const f = fallosDe(clave);
  if (f && f.n >= INTENTOS_USUARIO) {
    return res.status(429).json({ error: `Demasiados intentos con la contraseña actual equivocada. Espera ${VENTANA_MIN} minutos.` });
  }
  try {
    const pool = await poolPromise;
    const r = await pool.request().input("id", sql.Int, req.user.id)
      .query("SELECT usuario, rol, contrasena_hash FROM usuarios WHERE id = @id");
    const u = r.recordset[0];
    if (!u || !(await bcrypt.compare(actual, hashReal(u.contrasena_hash)))) {
      anotarFallo(clave);
      return res.status(400).json({ error: "La contraseña actual no es correcta." });
    }
    fallosLogin.delete(clave);
    const hash = await bcrypt.hash(c.p, 10);
    // Solo si nadie la cambió mientras tanto (por ejemplo, el administrador).
    const w = await pool.request()
      .input("id", sql.Int, req.user.id)
      .input("h", sql.NVarChar(200), hash)
      .input("antes", sql.NVarChar(200), u.contrasena_hash)
      .query(`UPDATE usuarios SET contrasena_hash = @h${(await hayCambiarContrasena(pool)) ? ", cambiar_contrasena = 0" : ""}
              WHERE id = @id AND contrasena_hash = @antes`);
    if (!w.rowsAffected[0]) {
      return res.status(409).json({ error: "Tu contraseña cambió mientras tanto. Cierra sesión y entra otra vez." });
    }
    const token = jwt.sign({ id: req.user.id, usuario: u.usuario, rol: u.rol, fp: huellaContrasena(hash) },
      process.env.JWT_SECRET, { expiresIn: "8h" });
    res.json({ ok: true, token });
  } catch (e) {
    fallo(res, e);
  }
});

/* ---------- Respaldos de la base de datos ---------- */
// La copia la escribe SQL Server en SU propio equipo. BACKUP_DIR (opcional, en .env) es una carpeta de ese equipo
// donde la cuenta del servicio de SQL Server pueda escribir. Si no se define, se usa la carpeta de respaldos por defecto.
const BACKUP_HORA = process.env.BACKUP_HORA || "02:00";   // formato HH:MM, hora del servidor
// Cuántas copias se conservan (mínimo 1; 14 si no se define o no es un número).
const BACKUP_CONSERVAR = Math.max(1, Math.floor(Number(process.env.BACKUP_CONSERVAR)) || 14);
const NOMBRE_BD = process.env.DB_NAME || "ConalepPagos";
// BACKUP_HORA en minutos desde la medianoche; null si no es una hora válida (entonces no hay respaldo automático).
const BACKUP_MINUTO = (() => {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(BACKUP_HORA).trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
})();
// 7 → "07"
const dosDigitos = (n) => String(n).padStart(2, "0");
const horaRespaldoTxt = () => `${dosDigitos(Math.floor(BACKUP_MINUTO / 60))}:${dosDigitos(BACKUP_MINUTO % 60)}`;
// true mientras se hace un respaldo, para no lanzar dos a la vez.
let respaldando = false;
// false = la última vez no se pudieron borrar las copias viejas (la pantalla lo avisa); null = todavía no se sabe.
let limpiezaRespaldosOk = null;
// Si todavía no existe la tabla respaldos_log (error 208) se explica qué hacer, en lugar de un error genérico.
const MSG_FALTA_RESPALDOS = "Falta crear la tabla de respaldos en la base de datos. Ejecuta sql/11-usuarios-respaldos.sql en SSMS.";
const sinTablaRespaldos = (e) => !!e && e.number === 208 && /respaldos_log/i.test(e.message);

// Hace una copia completa de la base, la anota en respaldos_log, hace la segunda copia (si está
// configurada) y borra las viejas. origen: "manual" o "automatico". Devuelve la ruta del archivo;
// si falla, anota el error en respaldos_log y lo vuelve a lanzar.
async function hacerRespaldo(origen) {
  if (respaldando) throw new Error("Ya hay un respaldo en curso.");
  respaldando = true;
  const pool = await poolPromise;
  try {
    if (!/^[A-Za-z0-9_]+$/.test(NOMBRE_BD)) throw new Error("El nombre de la base de datos tiene caracteres no permitidos para respaldar.");
    // Carpeta destino: BACKUP_DIR o, si no, la de respaldos por defecto de la instancia de SQL Server.
    let dir = process.env.BACKUP_DIR;
    if (!dir) {
      const d = await pool.request().query("SELECT CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS NVARCHAR(500)) AS ruta");
      dir = d.recordset[0].ruta;
    }
    if (!dir) throw new Error("No se encontró una carpeta de respaldos. Define BACKUP_DIR en el archivo .env.");
    // La ruta es del equipo de SQL Server (puede no ser Windows): se respeta su separador.
    // Nombre del archivo: <base>_AAAAMMDD_HHMM.bak
    const sep = dir.includes("/") && !dir.includes("\\") ? "/" : "\\";
    const ahora = new Date();
    const p2 = dosDigitos;
    const sello = `${ahora.getFullYear()}${p2(ahora.getMonth() + 1)}${p2(ahora.getDate())}_${p2(ahora.getHours())}${p2(ahora.getMinutes())}`;
    const archivo = dir.replace(/[\\/]+$/, "") + sep + `${NOMBRE_BD}_${sello}.bak`;

    // INIT sobrescribe un archivo con el mismo nombre; CHECKSUM verifica las páginas al copiarlas.
    // El nombre de la base no puede ir como parámetro: por eso se validó arriba.
    await pool
      .request()
      .input("ruta", sql.NVarChar(500), archivo)
      .query(`BACKUP DATABASE [${NOMBRE_BD}] TO DISK = @ruta WITH INIT, CHECKSUM`);
    await registrarRespaldo(pool, true, archivo, null, origen);
    const copia = await copiarRespaldo(pool, sello);
    limpiezaRespaldosOk = limpiarRespaldosViejos(archivo) && (copia ? limpiarRespaldosViejos(copia) : true);
    return archivo;
  } catch (e) {
    await registrarRespaldo(pool, false, null, e.message, origen).catch(() => {});
    throw e;
  } finally {
    respaldando = false;
  }
}

// BACKUP_COPIA_DIR (opcional): una segunda carpeta (una USB o una carpeta de red donde pueda escribir la cuenta del servicio
// de SQL Server) que recibe otra copia, para no perderlo todo si falla el disco. Va con COPY_ONLY para no cambiar la
// secuencia de los respaldos normales. Si falla, el respaldo principal ya está hecho: se anota el error (origen «copia») y
// la pantalla muestra el aviso rojo. Devuelve la ruta de la copia, o null.
async function copiarRespaldo(pool, sello) {
  const dir = process.env.BACKUP_COPIA_DIR;
  if (!dir) return null;
  const sep = dir.includes("/") && !dir.includes("\\") ? "/" : "\\";
  const archivo = dir.replace(/[\\/]+$/, "") + sep + `${NOMBRE_BD}_${sello}.bak`;
  try {
    await pool.request().input("ruta", sql.NVarChar(500), archivo)
      .query(`BACKUP DATABASE [${NOMBRE_BD}] TO DISK = @ruta WITH COPY_ONLY, INIT, CHECKSUM`);
    await registrarRespaldo(pool, true, archivo, null, "copia");
    return archivo;
  } catch (e) {
    console.error("La copia en BACKUP_COPIA_DIR falló:", e.message);
    await registrarRespaldo(pool, false, null, "La copia en la segunda carpeta (BACKUP_COPIA_DIR) falló: " + e.message +
      " El respaldo principal sí se hizo. Revisa que la carpeta exista (si es una USB, que esté conectada).", "copia").catch(() => {});
    return null;
  }
}

// Anota en respaldos_log el resultado de un respaldo (correcto o fallido).
async function registrarRespaldo(pool, ok, archivo, error, origen) {
  await pool
    .request()
    .input("ok", sql.Bit, ok)
    .input("archivo", sql.NVarChar(500), archivo)
    .input("error", sql.NVarChar(1000), error ? String(error).slice(0, 1000) : null)
    .input("origen", sql.NVarChar(20), origen)
    .query("INSERT INTO respaldos_log (ok, archivo, error, origen) VALUES (@ok, @archivo, @error, @origen)");
}

// Deja en la carpeta de la copia recién hecha solo las BACKUP_CONSERVAR más recientes (la de BACKUP_DIR o la carpeta por
// defecto de SQL Server). Solo lo intenta si Node ve el archivo recién creado, es decir, si SQL Server está en este mismo
// equipo: así nunca toca una carpeta que no es la de los respaldos. Solo borra archivos con nuestro formato de nombre.
// Devuelve false si no pudo (la pantalla «Respaldos» lo avisa).
function limpiarRespaldosViejos(archivo) {
  const dir = path.dirname(archivo);
  try {
    try {
      fs.statSync(archivo);
    } catch (e) {
      throw new Error(["EACCES", "EPERM"].includes(e.code)
        ? "Windows no le da permiso a esta cuenta para abrir la carpeta"
        : "la carpeta no está en este equipo (SQL Server está en otra computadora)");
    }
    const patron = new RegExp(`^${NOMBRE_BD}_\\d{8}_\\d{4}\\.bak$`);
    const archivos = fs.readdirSync(dir).filter((f) => patron.test(f)).sort();   // el nombre lleva la fecha: orden = antigüedad
    archivos.slice(0, Math.max(0, archivos.length - BACKUP_CONSERVAR)).forEach((f) => fs.unlinkSync(path.join(dir, f)));
    return true;
  } catch (e) {
    console.warn(`AVISO: no se pudieron borrar las copias viejas de ${dir}: ${e.message}. Bórralas a mano, o define en .env ` +
      "un BACKUP_DIR que puedan abrir tanto SQL Server como esta cuenta (por ejemplo C:\\RespaldosConalep).");
    return false;
  }
}

// Lo que muestra la pantalla «Respaldos» y el panel: último intento, última copia buena, alerta
// ("nunca", "fallo", "vieja" o null) y la configuración vigente.
async function estadoRespaldo() {
  const pool = await poolPromise;
  const r = await pool.request().query(`
    SELECT TOP 1 CONVERT(NVARCHAR(16), fecha, 120) AS fecha, ok, archivo, error, origen FROM respaldos_log ORDER BY id DESC;
    SELECT TOP 1 CONVERT(NVARCHAR(16), fecha, 120) AS fecha, DATEDIFF(MINUTE, fecha, GETDATE()) AS minutos
      FROM respaldos_log WHERE ok = 1 ORDER BY id DESC;`);
  const ultimo = r.recordsets[0][0] || null;
  const ultimoOk = r.recordsets[1][0] || null;
  // Alerta si el último intento falló o si no hay una copia buena en las últimas 36 horas.
  const alerta = !ultimo ? "nunca" : !ultimo.ok ? "fallo" : ultimoOk.minutos > 36 * 60 ? "vieja" : null;
  return {
    ultimo, ultimoOk: ultimoOk && ultimoOk.fecha, alerta, error: ultimo && !ultimo.ok ? ultimo.error : null,
    automatico: BACKUP_MINUTO === null ? null : horaRespaldoTxt(),   // hora del respaldo automático (null = desactivado)
    conservar: BACKUP_CONSERVAR,
    limpieza: limpiezaRespaldosOk,
    copia: process.env.BACKUP_COPIA_DIR || null,   // segunda carpeta (opcional)
  };
}

// GET /api/respaldos · admin → estado de los respaldos
app.get("/api/respaldos", auth, solo("admin"), async (req, res) => {
  try {
    res.json(await estadoRespaldo());
  } catch (e) {
    if (sinTablaRespaldos(e)) return res.status(500).json({ error: MSG_FALTA_RESPALDOS });
    fallo(res, e);
  }
});

// POST /api/respaldos · admin → hace un respaldo ahora y devuelve el estado
app.post("/api/respaldos", auth, solo("admin"), async (req, res) => {
  try {
    await hacerRespaldo("manual");
    res.json(await estadoRespaldo());
  } catch (e) {
    console.error("Respaldo manual falló:", e.message);
    res.status(500).json({ error: "No se pudo hacer el respaldo: " + (sinTablaRespaldos(e) ? MSG_FALTA_RESPALDOS : e.message) });
  }
});

// Respaldo automático: una copia correcta cada día a partir de BACKUP_HORA. Si a esa hora el servidor estaba apagado (lo
// normal si la computadora se apaga en la noche), la copia se hace en cuanto se enciende. Cuenta cualquier copia correcta
// hecha desde la hora de hoy, también una manual. Si falla, se vuelve a intentar cada REINTENTO_RESPALDO_MIN minutos;
// mientras tanto la pantalla muestra el aviso rojo con el error.
const REINTENTO_RESPALDO_MIN = 60;
let respaldoListoDia = "";    // día (AAAA-MM-DD) que ya tiene su copia: ese día ya no se consulta la base
let respaldoReintentoEn = 0;  // después de un fallo no se intenta antes de este momento (ms)
let revisandoRespaldo = false;

// Se ejecuta cada minuto: si ya es la hora y hoy no hay copia buena, la hace.
async function revisarRespaldoAutomatico() {
  const ahora = new Date();
  const hoy = hoyISO();
  if (revisandoRespaldo || respaldando || respaldoListoDia === hoy || Date.now() < respaldoReintentoEn) return;
  if (ahora.getHours() * 60 + ahora.getMinutes() < BACKUP_MINUTO) return;   // todavía no es la hora de hoy
  revisandoRespaldo = true;
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input("desde", sql.VarChar(19), `${hoy} ${horaRespaldoTxt()}:00`)
      .query("SELECT COUNT(*) AS n FROM respaldos_log WHERE ok = 1 AND fecha >= CONVERT(datetime, @desde, 120)");
    if (!r.recordset[0].n) {
      const f = await hacerRespaldo("automatico");
      console.log("Respaldo automático listo:", f);
    }
    respaldoListoDia = hoy;
  } catch (e) {
    respaldoReintentoEn = Date.now() + REINTENTO_RESPALDO_MIN * 60000;
    console.error(`Respaldo automático falló (se intenta otra vez en ${REINTENTO_RESPALDO_MIN} minutos):`,
      sinTablaRespaldos(e) ? MSG_FALTA_RESPALDOS : e.message);
  } finally {
    revisandoRespaldo = false;
  }
}

// Enciende el respaldo automático; se llama una vez, cuando el servidor ya está escuchando.
function programarRespaldos() {
  if (BACKUP_MINUTO === null) {
    return console.warn("AVISO: BACKUP_HORA no es una hora válida (usa HH:MM, por ejemplo 02:00); respaldos automáticos desactivados.");
  }
  console.log(`Respaldo automático: una copia al día a partir de las ${horaRespaldoTxt()} ` +
    "(si el servidor está apagado a esa hora, se hace al encenderlo).");
  revisarRespaldoAutomatico();
  setInterval(revisarRespaldoAutomatico, 60 * 1000);
}

/* ---------- Alumnos ---------- */
// Estatus del alumno (sql/13-alumnos-estatus.sql): solo los «Activo» salen en el pase de lista de su grupo. Mientras el
// script no se ejecute, todos cuentan como activos y no se puede dar de baja a nadie (el servidor lo explica).
const ESTATUS_ALUMNO = ["Activo", "Baja", "Egresado"];
const MSG_FALTA_ESTATUS = "Para dar de baja o egresar alumnos falta el estatus en la base de datos. Ejecuta sql/13-alumnos-estatus.sql en SSMS.";
const hayEstatus = (pool) => hayColumnas(pool, "alumnos", ["estatus"]);
// Condición fija de SQL para quedarse solo con los alumnos activos (alias opcional); vacía si todavía no hay estatus.
const soloActivosSql = (con, alias = "") => (con ? ` AND ${alias ? alias + "." : ""}estatus = 'Activo'` : "");

// La pantalla de «Consulta de alumnos» pagina y filtra en el navegador lo que llega del servidor. Si hay más alumnos
// que TOPE_LISTA, la pantalla lo avisa y los demás se encuentran con el buscador.
// La situación de pagos es un dato manual (Convenio no se puede deducir); junto a ella se manda lo que dice Pagos:
// cuántos pagos tiene pendientes el alumno y por cuánto.
// Sugerencias para el cuadro «Registrar pago» (admin), para inscribir a un alumno a un curso de Office (Informática) y para
// las listas de Vinculación y Desarrollo del Estudiante: hasta 8 alumnos cuyo nombre o matrícula contiene lo escrito.
// GET /api/alumnos/buscar?q=texto → hasta 8 sugerencias (con menos de 2 letras responde []).
// La matrícula exacta sale primero.
app.get("/api/alumnos/buscar", auth, solo("admin", "informatica", "vinculacion", "desarrollo_estudiante"), async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 120);
  if (q.length < 2) return res.json([]);
  try {
    const pool = await poolPromise;
    const conEstatus = await hayEstatus(pool);
    const r = await pool.request().input("q", sql.NVarChar(120), q)
      .query(`SELECT TOP 8 matricula, nombre, grupo, ${conEstatus ? "estatus" : "N'Activo'"} AS estatus
              FROM alumnos
              WHERE CHARINDEX(@q, nombre ${SIN_ACENTOS}) > 0 OR CHARINDEX(@q, matricula) > 0
              ORDER BY CASE WHEN matricula = @q THEN 0 ELSE 1 END, nombre`);
    res.json(r.recordset);
  } catch (e) {
    fallo(res, e);
  }
});

// GET /api/alumnos?q=&grupo= · admin → lista de alumnos con sus pagos pendientes.
// OUTER APPLY calcula por cada alumno cuántos pagos debe y cuánto suman.
app.get("/api/alumnos", auth, solo("admin"), async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 120);
  try {
    const pool = await poolPromise;
    const conEstatus = await hayEstatus(pool);
    const r = await pool
      .request()
      .input("q", sql.NVarChar(120), q)
      .input("grupo", sql.NVarChar(10), String(req.query.grupo || "").trim().slice(0, 10) || null)
      .input("tope", sql.Int, TOPE_LISTA)
      .query(`SELECT TOP (@tope) a.matricula, a.nombre, a.genero, a.grupo, a.situacion,
                     ${conEstatus ? "a.estatus" : "N'Activo'"} AS estatus,
                     ISNULL(p.pendientes, 0) AS pendientes, ISNULL(p.monto_pendiente, 0) AS monto_pendiente,
                     COUNT(*) OVER() AS total_filas
              FROM alumnos a
              OUTER APPLY (SELECT COUNT(*) AS pendientes, SUM(x.monto) AS monto_pendiente
                           FROM pagos_alumnos x WHERE x.matricula = a.matricula AND x.estado = 'Pendiente') p
              WHERE (@q = '' OR CHARINDEX(@q, a.nombre ${SIN_ACENTOS}) > 0 OR CHARINDEX(@q, a.matricula) > 0)
                AND (@grupo IS NULL OR a.grupo = @grupo)
              ORDER BY a.nombre`);
    res.json({ ...listaConTotal(r.recordset), con_estatus: conEstatus });
  } catch (e) {
    fallo(res, e);
  }
});

// esAlta: al registrar, una situación vacía es «Al corriente» y un estatus vacío es «Activo». Al editar siempre se
// mandan los que tiene el alumno, así que un valor vacío o desconocido se rechaza en lugar de cambiarlo en silencio.
function leerAlumno(b, esAlta = true) {
  const { matricula, nombre, genero, grupo, situacion, estatus } = b || {};
  const m = String(matricula ?? "").trim();
  const n = String(nombre ?? "").trim();
  const g = String(grupo ?? "").trim();
  if (!/^\d{4,15}$/.test(m)) return { error: "La matrícula debe tener solo números (4 a 15 dígitos)." };
  if (n.length < 3) return { error: "Escribe el nombre completo del alumno." };
  if (n.length > 120) return { error: "El nombre no puede tener más de 120 caracteres." };
  if (!["Masculino", "Femenino"].includes(genero)) return { error: "Elige el género." };
  if (!g) return { error: "Escribe el grupo." };
  if (g.length > 10) return { error: "El grupo no puede tener más de 10 caracteres." };   // alumnos.grupo es NVARCHAR(10)
  const vacio = (v) => v === undefined || v === null || v === "";
  if (vacio(situacion) && !esAlta) return { error: "Elige la situación de pagos." };
  if (!vacio(situacion) && !["Al corriente", "Convenio", "Adeudo"].includes(situacion)) {
    return { error: "La situación de pagos no es válida. Usa Al corriente, Convenio o Adeudo." };
  }
  if (!vacio(estatus) && !ESTATUS_ALUMNO.includes(estatus)) {
    return { error: "El estatus no es válido. Usa Activo, Baja o Egresado." };
  }
  return {
    d: {
      matricula: m, nombre: n, genero, grupo: g,
      situacion: vacio(situacion) ? "Al corriente" : situacion,
      estatus: vacio(estatus) ? null : estatus,   // null = no se mandó (al editar se deja el que tiene)
    },
  };
}

// Parámetros @matricula, @nombre, @genero, @grupo, @situacion y @estatus de un alumno.
function datosAlumno(request, d) {
  return request
    .input("matricula", sql.NVarChar(15), d.matricula)
    .input("nombre", sql.NVarChar(120), d.nombre)
    .input("genero", sql.NVarChar(10), d.genero)
    .input("grupo", sql.NVarChar(10), d.grupo)
    .input("situacion", sql.NVarChar(20), d.situacion)
    .input("estatus", sql.NVarChar(10), d.estatus || "Activo");
}

// Sin la columna estatus, cualquier estatus distinto de «Activo» no se puede guardar: se avisa qué script falta.
const pideEstatusSinColumna = (d, conEstatus) => !conEstatus && d.estatus && d.estatus !== "Activo";

// POST /api/alumnos · admin → registra un alumno.
app.post("/api/alumnos", auth, solo("admin"), async (req, res) => {
  const { d, error } = leerAlumno(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    const conEstatus = await hayEstatus(pool);
    if (pideEstatusSinColumna(d, conEstatus)) return res.status(400).json({ error: MSG_FALTA_ESTATUS });
    await datosAlumno(pool.request(), d).query(
      `INSERT INTO alumnos (matricula, nombre, genero, grupo, situacion${conEstatus ? ", estatus" : ""})
       VALUES (@matricula, @nombre, @genero, @grupo, @situacion${conEstatus ? ", @estatus" : ""})`
    );
    res.status(201).json({ ok: true });
  } catch (e) {
    if (e.number === 2627 || e.number === 2601) {
      return res.status(400).json({ error: "Esa matrícula ya está registrada." });
    }
    fallo(res, e);
  }
});

// PUT /api/alumnos/:matricula · admin → edita un alumno (la matrícula no cambia).
app.put("/api/alumnos/:matricula", auth, solo("admin"), async (req, res) => {
  const original = String(req.params.matricula || "").trim();
  const { d, error } = leerAlumno(req.body, false);
  if (error) return res.status(400).json({ error });
  if (d.matricula !== original) {
    return res.status(400).json({ error: "La matrícula no se puede cambiar." });
  }
  try {
    const pool = await poolPromise;
    const conEstatus = await hayEstatus(pool);
    if (pideEstatusSinColumna(d, conEstatus)) return res.status(400).json({ error: MSG_FALTA_ESTATUS });
    const r = await datosAlumno(pool.request(), d).query(
      `UPDATE alumnos SET nombre = @nombre, genero = @genero, grupo = @grupo, situacion = @situacion
              ${conEstatus && d.estatus ? ", estatus = @estatus" : ""}
       WHERE matricula = @matricula`
    );
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró el alumno." });
    res.json({ ok: true });
  } catch (e) {
    fallo(res, e);
  }
});

// «Corregir todas»: pone la situación que dicen los pagos a los alumnos en los que no coincide. Al corriente con pagos
// pendientes pasa a Adeudo, y Adeudo sin pagos pendientes pasa a Al corriente. «Convenio» no se toca nunca (es un
// acuerdo que no se deduce de los pagos). Con simular: true solo cuenta, para que la pantalla lo confirme.
const SQL_PENDIENTES = "EXISTS (SELECT 1 FROM pagos_alumnos p WHERE p.matricula = a.matricula AND p.estado = 'Pendiente')";
// POST /api/alumnos/corregir-situacion · admin · { simular? } → { a_adeudo, a_corriente }
app.post("/api/alumnos/corregir-situacion", auth, solo("admin"), async (req, res) => {
  try {
    const pool = await poolPromise;
    if (req.body?.simular) {
      // SQL Server no deja un EXISTS dentro de SUM: primero se marca a cada alumno y luego se cuenta.
      const r = await pool.request().query(`
        SELECT SUM(CASE WHEN x.situacion = 'Al corriente' AND x.pendientes = 1 THEN 1 ELSE 0 END) AS a_adeudo,
               SUM(CASE WHEN x.situacion = 'Adeudo' AND x.pendientes = 0 THEN 1 ELSE 0 END) AS a_corriente
        FROM (SELECT a.situacion, CASE WHEN ${SQL_PENDIENTES} THEN 1 ELSE 0 END AS pendientes FROM alumnos a) x`);
      const f = r.recordset[0];
      return res.json({ ok: true, a_adeudo: f.a_adeudo || 0, a_corriente: f.a_corriente || 0 });
    }
    const r = await enTransaccion(pool, async (rq) => {
      const x = await rq().query(`UPDATE a SET situacion = 'Adeudo' FROM alumnos a WHERE a.situacion = 'Al corriente' AND ${SQL_PENDIENTES}`);
      const y = await rq().query(`UPDATE a SET situacion = 'Al corriente' FROM alumnos a WHERE a.situacion = 'Adeudo' AND NOT ${SQL_PENDIENTES}`);
      return { a_adeudo: x.rowsAffected[0], a_corriente: y.rowsAffected[0] };
    });
    res.json({ ok: true, ...r });
  } catch (e) { fallo(res, e); }
});

// Cambio de semestre: a varios alumnos a la vez, cambia el grupo, el estatus (por ejemplo, Egresado) o los dos.
// Todo en una transacción: o se cambian todos o ninguno.
const TOPE_LOTE_ALUMNOS = 500;
// POST /api/alumnos/lote · admin · { matriculas: [...], grupo?, estatus? } → { cambiados }
app.post("/api/alumnos/lote", auth, solo("admin"), async (req, res) => {
  const lista = Array.isArray(req.body?.matriculas) ? [...new Set(req.body.matriculas.map((m) => String(m).trim()))] : [];
  const grupo = req.body?.grupo == null || req.body.grupo === "" ? null : String(req.body.grupo).trim();
  const estatus = req.body?.estatus == null || req.body.estatus === "" ? null : String(req.body.estatus);
  if (!lista.length) return res.status(400).json({ error: "Elige al menos un alumno." });
  if (lista.length > TOPE_LOTE_ALUMNOS) return res.status(400).json({ error: `Se pueden cambiar hasta ${TOPE_LOTE_ALUMNOS} alumnos a la vez.` });
  if (lista.some((m) => !/^\d{4,15}$/.test(m))) return res.status(400).json({ error: "Hay una matrícula que no es válida. Actualiza la lista." });
  if (grupo === null && estatus === null) return res.status(400).json({ error: "Escribe el grupo nuevo o elige el estatus." });
  if (grupo !== null && (!grupo || grupo.length > 10)) return res.status(400).json({ error: "El grupo debe tener de 1 a 10 caracteres." });
  if (estatus !== null && !ESTATUS_ALUMNO.includes(estatus)) return res.status(400).json({ error: "El estatus no es válido. Usa Activo, Baja o Egresado." });
  try {
    const pool = await poolPromise;
    if (estatus !== null && !(await hayEstatus(pool))) return res.status(400).json({ error: MSG_FALTA_ESTATUS });
    const cambios = [grupo !== null ? "grupo = @grupo" : "", estatus !== null ? "estatus = @estatus" : ""].filter(Boolean).join(", ");
    const n = await enTransaccion(pool, async (rq) => {
      let total = 0;
      for (const m of lista) {
        const r = await rq()
          .input("m", sql.NVarChar(15), m)
          .input("grupo", sql.NVarChar(10), grupo)
          .input("estatus", sql.NVarChar(10), estatus)
          .query(`UPDATE alumnos SET ${cambios} WHERE matricula = @m`);
        total += r.rowsAffected[0];
      }
      return total;
    });
    res.json({ ok: true, cambiados: n });
  } catch (e) { fallo(res, e); }
});

/* ---------- Importar alumnos desde Excel ---------- */
// El navegador lee el Excel (con la librería XLSX que ya usan las exportaciones) y manda las filas como JSON.
// Aquí se valida TODO otra vez (nunca se confía en lo que manda el navegador) y se guarda en una sola transacción.
// Los alumnos nuevos se agregan. Con actualizar:true, a los que ya existen se les ponen los datos del archivo (nombre,
// género y grupo; la situación y el estatus solo si el archivo trae esa columna llena): así el cambio de semestre se
// hace con un solo archivo. Con actualizar:false se omiten, como antes.
// Es una sola ruta con dos pasos: confirmar:false solo REVISA (vista previa) y confirmar:true guarda.
const MAX_FILAS_IMPORTAR = 2000;
const GENERO_HOMBRE = new Set(["masculino", "hombre", "h"]);
const GENERO_MUJER = new Set(["femenino", "mujer", "f"]);
const SITUACIONES = new Map([["al corriente", "Al corriente"], ["convenio", "Convenio"], ["adeudo", "Adeudo"]]);
const ESTATUS_IMPORTAR = new Map([["activo", "Activo"], ["baja", "Baja"], ["egresado", "Egresado"]]);
// Datos que se comparan y se actualizan de un alumno existente, en el orden en que se muestran.
const CAMPOS_ALUMNO = [["nombre", "Nombre"], ["genero", "Género"], ["grupo", "Grupo"], ["situacion", "Situación"], ["estatus", "Estatus"]];

// Para comparar textos sin importar acentos, mayúsculas ni espacios de más.
const sinAcentos = (v) =>
  String(v ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

// Lo que llega de una celda de Excel como texto limpio (una matrícula numérica llega como número: 20240001).
// Solo se aceptan textos y números; cualquier otra cosa (null, objetos, listas, verdadero/falso) cuenta como celda vacía.
const textoCelda = (v) =>
  (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "").replace(/\s+/g, " ").trim();

// Revisa las filas con las mismas reglas del formulario (leerAlumno) y contra los alumnos que ya existen
// (existentes: matrícula → datos actuales). Devuelve un resultado por fila, en el mismo orden, con estado
// "nuevo" | "actualizar" (existe y cambia algo) | "existe" (sin cambios, o actualizar = false) | "error".
function analizarFilasAlumnos(filas, existentes, actualizar, conEstatus) {
  // Paso 1: texto limpio de cada celda; las filas totalmente vacías se descartan.
  const crudas = filas
    .map((x, i) => {
      const f = x && typeof x === "object" ? x : {};
      return {
        fila: Number.isInteger(f.fila) && f.fila > 0 ? f.fila : i + 1,
        matricula: textoCelda(f.matricula).replace(/ /g, ""),
        nombre: textoCelda(f.nombre),
        genero: textoCelda(f.genero),
        grupo: textoCelda(f.grupo),
        situacion: textoCelda(f.situacion),
        estatus: textoCelda(f.estatus),
      };
    })
    .filter((f) => f.matricula || f.nombre || f.genero || f.grupo || f.situacion || f.estatus);   // las filas vacías no cuentan

  // La letra "M" en Género es ambigua (¿Masculino o Mujer?). Se decide por el resto de la columna:
  // si el archivo usa H u Hombre para los hombres, la M es Mujer; si usa F o Femenino para las mujeres, la M es Masculino.
  const claves = new Set(crudas.map((f) => sinAcentos(f.genero)));
  const usaH = claves.has("h") || claves.has("hombre");
  const usaF = claves.has("f") || claves.has("femenino");
  const generoM = usaH && !usaF ? "Femenino" : usaF && !usaH ? "Masculino" : null;
  let usoM = false;

  const vistas = new Map();   // matrícula → fila en la que apareció primero dentro del archivo
  // Paso 3: cada fila se normaliza (género, situación, estatus), se valida y se compara con la base.
  const resultado = crudas.map((c) => {
    const g = sinAcentos(c.genero);
    let genero = "";
    let avisoGenero = "";
    if (GENERO_HOMBRE.has(g)) genero = "Masculino";
    else if (GENERO_MUJER.has(g)) genero = "Femenino";
    else if (g === "m" && generoM) { genero = generoM; usoM = true; }
    else if (g === "m") avisoGenero = "La letra «M» en Género es ambigua. Escribe Masculino o Femenino.";
    else if (g) avisoGenero = `Género «${c.genero}» no válido. Escribe Masculino o Femenino.`;

    const s = sinAcentos(c.situacion);
    const avisoSituacion = s && !SITUACIONES.has(s)
      ? `Situación «${c.situacion}» no válida. Usa Al corriente, Convenio o Adeudo.` : "";
    const situacion = s ? SITUACIONES.get(s) || "Al corriente" : "Al corriente";   // vacía = Al corriente, como en el formulario

    const e = sinAcentos(c.estatus);
    const estatus = e ? ESTATUS_IMPORTAR.get(e) || null : null;
    const avisoEstatus = e && !estatus ? `Estatus «${c.estatus}» no válido. Usa Activo, Baja o Egresado.`
      : estatus && estatus !== "Activo" && !conEstatus ? MSG_FALTA_ESTATUS : "";

    // leerAlumno aplica las reglas de siempre (matrícula de 4 a 15 dígitos, nombre, género y grupo).
    // Si el género ya se avisó arriba, se le pasa uno válido para que no lo repita.
    const r = leerAlumno({
      matricula: c.matricula, nombre: c.nombre, genero: avisoGenero ? "Masculino" : genero, grupo: c.grupo, situacion,
    });
    const errores = [r.error, avisoGenero, avisoSituacion, avisoEstatus].filter(Boolean);
    if (errores.length) return { fila: c.fila, estado: "error", error: errores.join(" "), datos: null };
    r.d.estatus = estatus;   // null si el archivo no lo trae

    // Si la matrícula se repite dentro del archivo, solo cuenta la primera fila correcta.
    if (vistas.has(r.d.matricula)) {
      return {
        fila: c.fila, estado: "error", datos: null,
        error: `La matrícula ya aparece en la fila ${vistas.get(r.d.matricula)} de este archivo.`,
      };
    }
    vistas.set(r.d.matricula, c.fila);

    const actual = existentes.get(r.d.matricula);
    if (!actual) return { fila: c.fila, estado: "nuevo", error: null, datos: r.d };
    // Qué cambiaría: la situación y el estatus solo cuentan si el archivo los trae (una celda vacía no los toca).
    const cambios = CAMPOS_ALUMNO
      .filter(([k]) => (k === "situacion" ? !!s : k === "estatus" ? !!estatus : true))
      .filter(([k]) => String(actual[k] ?? "").trim() !== String(r.d[k] ?? "").trim())
      .map(([k, titulo]) => ({ campo: titulo, antes: actual[k] || null, despues: r.d[k] }));
    const datos = { ...r.d, situacion: s ? r.d.situacion : actual.situacion, estatus: estatus || null };
    return {
      fila: c.fila, error: null, datos, cambios,
      estado: actualizar && cambios.length ? "actualizar" : "existe",
    };
  });

  const avisos = [];
  if (usoM) {
    avisos.push(
      `La letra «M» de la columna Género se tomó como ${generoM}, porque el archivo usa ` +
      `${generoM === "Femenino" ? "H u Hombre para los hombres" : "F o Femenino para las mujeres"}.`
    );
  }
  return { filas: resultado, avisos };
}

// auth y solo("admin") ya corrieron en el app.use del principio (antes de leer el cuerpo de 2 MB). Se repiten a propósito,
// como en todas las rutas: así la ruta sigue protegida aunque alguien cambie o quite ese app.use.
// POST /api/alumnos/importar · admin · { filas, confirmar, actualizar } → { confirmado, avisos, filas }
app.post("/api/alumnos/importar", auth, solo("admin"), async (req, res) => {
  const { filas, confirmar, actualizar } = req.body || {};
  if (!Array.isArray(filas) || !filas.length) {
    return res.status(400).json({ error: "El archivo no tiene alumnos para importar." });
  }
  if (filas.length > MAX_FILAS_IMPORTAR) {
    return res.status(400).json({ error: `Máximo ${MAX_FILAS_IMPORTAR} alumnos por importación. Divide el archivo en partes.` });
  }
  try {
    const pool = await poolPromise;
    const conEstatus = await hayEstatus(pool);
    const ya = await pool.request()
      .query(`SELECT matricula, nombre, genero, grupo, situacion, ${conEstatus ? "estatus" : "N'Activo' AS estatus"} FROM alumnos`);
    const existentes = new Map(ya.recordset.map((x) => [String(x.matricula).trim(), x]));
    const { filas: resultado, avisos } = analizarFilasAlumnos(filas, existentes, actualizar === true, conEstatus);
    if (!resultado.length) return res.status(400).json({ error: "El archivo no tiene alumnos para importar." });

    const guardar = confirmar === true;
    if (guardar) {
      // Alumnos nuevos y actualizaciones en una sola transacción: si algo falla, no se guarda ninguno.
      await enTransaccion(pool, async (rq) => {
        for (const f of resultado.filter((x) => x.estado === "nuevo")) {
          const r = await datosAlumno(rq(), f.datos).query(
            `INSERT INTO alumnos (matricula, nombre, genero, grupo, situacion${conEstatus ? ", estatus" : ""})
             SELECT @matricula, @nombre, @genero, @grupo, @situacion${conEstatus ? ", @estatus" : ""}
             WHERE NOT EXISTS (SELECT 1 FROM alumnos WHERE matricula = @matricula)`
          );
          f.estado = r.rowsAffected[0] ? "importado" : "existe";
        }
        for (const f of resultado.filter((x) => x.estado === "actualizar")) {
          const r = await datosAlumno(rq(), f.datos).query(
            `UPDATE alumnos SET nombre = @nombre, genero = @genero, grupo = @grupo, situacion = @situacion
                    ${conEstatus && f.datos.estatus ? ", estatus = @estatus" : ""}
             WHERE matricula = @matricula`
          );
          f.estado = r.rowsAffected[0] ? "actualizado" : "error";
          if (!r.rowsAffected[0]) f.error = "El alumno ya no existe: alguien lo eliminó mientras se importaba.";
        }
      });
    }
    res.json({ ok: true, confirmado: guardar, avisos, filas: resultado });
  } catch (e) {
    if (e.number === 2627 || e.number === 2601) {
      return res.status(409).json({ error: "Otra persona registró una de las matrículas mientras se importaba. Revisa el archivo y vuelve a intentarlo." });
    }
    if (e.number === 8152) {
      return res.status(400).json({ error: "Algún dato es demasiado largo para la base de datos. Revisa el nombre y el grupo." });
    }
    fallo(res, e);
  }
});

/* ---------- Bitácora de pagos ---------- */
// Cada vez que se crea o se cambia un pago se guarda un renglón en bitacora_pagos: quién lo hizo, cuándo y los datos
// que tenía antes y después. Se guarda en la MISMA transacción que el pago: si falla uno, no se guarda ninguno.
// Todos los pagos (de alumnos y del plantel) se crean y se cambian solo con crearPago() y cambiarPago(),
// así ninguno se escapa de la bitácora. La tabla se crea con sql/10-bitacora-pagos.sql (en SSMS).
const MSG_FALTA_BITACORA = "Falta crear la bitácora de pagos en la base de datos. Ejecuta sql/10-bitacora-pagos.sql en SSMS.";
// Los dos tipos de pago comparten código. «campo» es la columna que dice de quién es el pago
// (matrícula del alumno o área del plantel) y «largo» su tamaño en la base.
const PAGOS = {
  alumnos: { tabla: "pagos_alumnos", campo: "matricula", largo: 15 },
  plantel: { tabla: "gastos_plantel", campo: "area", largo: 60 },
};
const CAMPOS_PAGO = ["matricula", "area", "concepto", "monto", "fecha", "estado"];   // en el orden en que se muestran
const centavos = (n) => Math.round(Number(n) * 100);   // el monto se compara en centavos para evitar errores de decimales
// JSON.parse que devuelve null en lugar de lanzar un error.
const leerJson = (texto) => { try { return JSON.parse(texto); } catch { return null; } };

// Los campos que cambiaron entre dos versiones de un pago: [{ campo, antes, despues }].
// Si "antes" es null (el pago se acaba de crear) salen todos los campos.
function diferenciasPago(antes, despues) {
  const a = antes || {};
  const d = despues || {};
  return CAMPOS_PAGO
    .filter((k) => k in a || k in d)
    .filter((k) => (k === "monto" ? centavos(a[k]) !== centavos(d[k]) : String(a[k] ?? "") !== String(d[k] ?? "")))
    .map((k) => ({ campo: k, antes: a[k] ?? null, despues: d[k] ?? null }));
}

// Guarda un renglón en la bitácora; quien llama ya está dentro de la transacción (rq).
async function anotarBitacora(rq, user, tipo, pagoId, accion, antes, despues) {
  await rq()
    .input("tipo", sql.NVarChar(10), tipo)
    .input("pago", sql.Int, pagoId)
    .input("accion", sql.NVarChar(15), accion)
    .input("uid", sql.Int, Number.isInteger(user.id) ? user.id : null)
    .input("usuario", sql.NVarChar(50), String(user.usuario || "").slice(0, 50))
    .input("ref", sql.NVarChar(200), `${despues[PAGOS[tipo].campo]} · ${despues.concepto}`.slice(0, 200))
    .input("antes", sql.NVarChar(sql.MAX), antes ? JSON.stringify(antes) : null)
    .input("despues", sql.NVarChar(sql.MAX), JSON.stringify(despues))
    .query(`INSERT INTO bitacora_pagos (tipo_pago, pago_id, accion, usuario_id, usuario, referencia, antes, despues)
            VALUES (@tipo, @pago, @accion, @uid, @usuario, @ref, @antes, @despues)`);
}

// Lee y valida un pago (de alumnos o del plantel) con los mismos límites que las columnas de la base, para que un dato
// largo se explique aquí en lugar de llegar a SQL Server y terminar en «Error del servidor».
// La fecha es la fecha real del pago; si no se manda, es la de hoy.
const MONTO_MAX = 9999999.99;   // las columnas monto son DECIMAL(10,2); este tope evita también montos escritos por error
function leerPago(tipo, b) {
  const { campo, largo } = PAGOS[tipo];
  const clave = String(b?.[campo] ?? "").trim();
  const concepto = String(b?.concepto ?? "").trim();
  const montoTxt = b?.monto;
  const monto = Number(montoTxt);
  const fecha = String(b?.fecha ?? "").trim() || hoyISO();
  const nombreClave = tipo === "alumnos" ? "La matrícula" : "El área";
  if (!clave) return { error: tipo === "alumnos" ? "Escribe la matrícula del alumno." : "Escribe el área." };
  if (clave.length > largo) return { error: `${nombreClave} no puede tener más de ${largo} caracteres.` };
  if (!concepto) return { error: "Escribe el concepto del pago." };
  if (concepto.length > 100) return { error: "El concepto no puede tener más de 100 caracteres." };
  if (montoTxt === "" || montoTxt === null || montoTxt === undefined || !Number.isFinite(monto) || monto < 0) {
    return { error: "Escribe un monto válido (0 o más)." };
  }
  if (monto > MONTO_MAX) return { error: "El monto no puede ser mayor a $9,999,999.99." };
  if (!ESTADOS.includes(b?.estado)) return { error: "Elige el estado del pago." };
  if (!fechaValida(fecha)) return { error: "La fecha del pago no es válida." };
  return { d: { [campo]: clave, concepto, monto: centavos(monto) / 100, fecha, estado: b.estado } };
}

// Crea un pago y lo anota en la bitácora. "d" trae { matricula | area, concepto, monto, fecha, estado } ya limpios.
async function crearPago(pool, user, tipo, d) {
  return enTransaccion(pool, (rq) => insertarPago(rq, user, tipo, d));
}
// Lo mismo, dentro de una transacción que ya está abierta (el cobro a un grupo crea varios pagos en una sola).
// rq() crea una consulta dentro de la transacción. Devuelve el id del pago nuevo.
async function insertarPago(rq, user, tipo, d) {
  const { tabla, campo, largo } = PAGOS[tipo];
  {
    const r = await rq()
      .input("clave", sql.NVarChar(largo), d[campo])
      .input("concepto", sql.NVarChar(100), d.concepto)
      .input("monto", sql.Decimal(10, 2), d.monto)
      .input("fecha", sql.VarChar(10), d.fecha)
      .input("estado", sql.NVarChar(15), d.estado)
      .query(`INSERT INTO ${tabla} (${campo}, concepto, monto, fecha, estado)
              OUTPUT INSERTED.id
              VALUES (@clave, @concepto, @monto, CONVERT(date, @fecha, 23), @estado)`);
    const id = r.recordset[0].id;
    await anotarBitacora(rq, user, tipo, id, "creacion", null, d);
    return id;
  }
}

// Cambia un pago y anota qué había antes. Devuelve "ok", "sin_cambios" (no se guarda nada) o "no_existe".
async function cambiarPago(pool, user, tipo, id, d) {
  const { tabla, campo, largo } = PAGOS[tipo];
  return enTransaccion(pool, async (rq) => {
    // Se bloquea el renglón mientras se cambia, para anotar exactamente lo que había antes.
    const previo = await rq().input("id", sql.Int, id)
      .query(`SELECT ${campo} AS clave, concepto, monto, CONVERT(varchar(10), fecha, 23) AS fecha, estado
              FROM ${tabla} WITH (UPDLOCK, ROWLOCK) WHERE id = @id`);
    const fila = previo.recordset[0];
    if (!fila) return "no_existe";
    const antes = {
      [campo]: String(fila.clave ?? "").trim(),
      concepto: String(fila.concepto ?? "").trim(),
      monto: centavos(fila.monto) / 100,
      fecha: fila.fecha,
      estado: String(fila.estado ?? "").trim(),
    };
    if (!diferenciasPago(antes, d).length) return "sin_cambios";
    await rq()
      .input("id", sql.Int, id)
      .input("clave", sql.NVarChar(largo), d[campo])
      .input("concepto", sql.NVarChar(100), d.concepto)
      .input("monto", sql.Decimal(10, 2), d.monto)
      .input("fecha", sql.VarChar(10), d.fecha)
      .input("estado", sql.NVarChar(15), d.estado)
      .query(`UPDATE ${tabla}
              SET ${campo} = @clave, concepto = @concepto, monto = @monto, fecha = CONVERT(date, @fecha, 23), estado = @estado
              WHERE id = @id`);
    await anotarBitacora(rq, user, tipo, id, "modificacion", antes, d);
    return "ok";
  });
}

// Error 547 al guardar un pago: o la matrícula no existe (llave hacia alumnos) o la base todavía no acepta «Cancelado».
const MSG_FALTA_CANCELADO = "La base de datos todavía no acepta pagos cancelados. Ejecuta sql/16-pagos-cuentas.sql en SSMS.";
function error547Pago(res, e) {
  if (/CHECK/i.test(e.message)) return res.status(400).json({ error: MSG_FALTA_CANCELADO });
  return res.status(400).json({ error: "Esa matrícula no existe." });
}

// Si todavía no existe la tabla de la bitácora (error 208) se explica qué hacer, en lugar de un error genérico.
function falloPago(res, e) {
  if (e.number === 208 && /bitacora_pagos/i.test(e.message)) {
    console.error(e.message);
    return res.status(500).json({ error: MSG_FALTA_BITACORA });
  }
  fallo(res, e);
}

/* ---------- Pagos de alumnos ---------- */
// Filtros de las listas de pagos: q (texto) y estado. Se aplican en el servidor, sobre TODOS los pagos, para que el
// buscador encuentre también los pagos viejos que no caben en la lista.
// desde / hasta (fechas del pago, inclusive) sirven para el corte de caja: la respuesta trae, además de la lista, cuánto
// suma lo pagado y lo pendiente de TODO lo que coincide con los filtros (aunque no quepa en la lista).
function rangoPagos(query) {
  const desde = String(query.desde || "").trim() || null;
  const hasta = String(query.hasta || "").trim() || null;
  if ((desde && !fechaValida(desde)) || (hasta && !fechaValida(hasta))) return { error: "Escribe fechas válidas." };
  if (desde && hasta && hasta < desde) return { error: "La fecha «hasta» no puede ser anterior a «desde»." };
  return { desde, hasta };
}

// Pone los parámetros de los filtros de las listas de pagos; null significa «sin ese filtro».
function filtrosPago(req, request, rango) {
  const q = String(req.query.q || "").trim().slice(0, 100);
  const estado = String(req.query.estado || "");
  const matricula = String(req.query.matricula || "").trim().slice(0, 15);
  return request
    .input("q", sql.NVarChar(100), q || null)
    .input("matricula", sql.NVarChar(15), matricula || null)
    .input("estado", sql.NVarChar(15), ESTADOS.includes(estado) ? estado : null)
    .input("desde", sql.VarChar(10), rango.desde)
    .input("hasta", sql.VarChar(10), rango.hasta)
    .input("tope", sql.Int, TOPE_LISTA);
}
// Fragmentos fijos de SQL (sin datos del usuario) para el rango de fechas y las sumas de las dos listas de pagos.
const sqlRangoPago = (col) =>
  `(@desde IS NULL OR ${col} >= CONVERT(date, @desde, 23)) AND (@hasta IS NULL OR ${col} <= CONVERT(date, @hasta, 23))`;
const sqlSumasPago = (estado, monto) =>
  `SUM(CASE WHEN ${estado} = 'Pagado' THEN ${monto} ELSE 0 END) OVER() AS suma_pagado,
   SUM(CASE WHEN ${estado} = 'Pendiente' THEN ${monto} ELSE 0 END) OVER() AS suma_pendiente`;
// Como listaConTotal, más { sumas: { pagado, pendiente } } de todo lo que coincide con los filtros.
function listaConSumas(recordset) {
  const f = recordset[0];
  return {
    ...listaConTotal(recordset.map(({ suma_pagado, suma_pendiente, ...x }) => x)),
    sumas: { pagado: f ? Number(f.suma_pagado) : 0, pendiente: f ? Number(f.suma_pendiente) : 0 },
  };
}

// GET /api/pagos/alumnos?q=&estado=&matricula=&desde=&hasta= · admin → lista de pagos de alumnos
app.get("/api/pagos/alumnos", auth, solo("admin"), async (req, res) => {
  const rango = rangoPagos(req.query);
  if (rango.error) return res.status(400).json({ error: rango.error });
  try {
    const pool = await poolPromise;
    const r = await filtrosPago(req, pool.request(), rango).query(`
      SELECT TOP (@tope) p.id, p.matricula, a.nombre, a.grupo, p.concepto, p.monto,
             CONVERT(varchar(10), p.fecha, 23) AS fecha, p.estado, COUNT(*) OVER() AS total_filas,
             ${sqlSumasPago("p.estado", "p.monto")}
      FROM pagos_alumnos p
      JOIN alumnos a ON a.matricula = p.matricula
      WHERE (@estado IS NULL OR p.estado = @estado)
        AND (@matricula IS NULL OR p.matricula = @matricula)
        AND ${sqlRangoPago("p.fecha")}
        AND (@q IS NULL OR CHARINDEX(@q, p.matricula) > 0 OR CHARINDEX(@q, a.nombre ${SIN_ACENTOS}) > 0
             OR CHARINDEX(@q, p.concepto ${SIN_ACENTOS}) > 0)
      ORDER BY p.fecha DESC, p.id DESC`);
    res.json(listaConSumas(r.recordset));
  } catch (e) {
    fallo(res, e);
  }
});

// POST /api/pagos/alumnos · admin → registra un pago (queda en la bitácora)
app.post("/api/pagos/alumnos", auth, solo("admin"), async (req, res) => {
  const { d, error } = leerPago("alumnos", req.body);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    await crearPago(pool, req.user, "alumnos", d);
    res.status(201).json({ ok: true });
  } catch (e) {
    if (e.number === 547) return error547Pago(res, e);
    falloPago(res, e);
  }
});

// PUT /api/pagos/alumnos/:id · admin → cambia un pago (también para marcarlo «Cancelado»)
app.put("/api/pagos/alumnos/:id", auth, solo("admin"), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Pago no válido." });
  const { d, error } = leerPago("alumnos", req.body);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    const r = await cambiarPago(pool, req.user, "alumnos", id, d);
    if (r === "no_existe") return res.status(404).json({ error: "No se encontró el pago." });
    res.json({ ok: true });
  } catch (e) {
    if (e.number === 547) return error547Pago(res, e);
    falloPago(res, e);
  }
});

// Cobro a todo un grupo: crea el mismo pago, «Pendiente», a cada alumno ACTIVO del grupo, en una sola transacción y
// cada uno con su renglón en la bitácora. Se salta a quien ya tiene un pago con ese concepto (que no esté cancelado),
// para que repetir el cobro por error no duplique nada. Con simular: true solo cuenta, para que la pantalla lo confirme.
const TOPE_COBRO_GRUPO = 200;
// POST /api/pagos/alumnos/grupo · admin · { grupo, concepto, monto, fecha?, simular? }
// → { alumnos, creados, omitidos }
app.post("/api/pagos/alumnos/grupo", auth, solo("admin"), async (req, res) => {
  const grupo = String(req.body?.grupo ?? "").trim();
  if (!grupo || grupo.length > 10) return res.status(400).json({ error: "Elige el grupo (hasta 10 caracteres)." });
  const { d, error } = leerPago("alumnos", { ...req.body, matricula: "-", estado: "Pendiente" });
  if (error) return res.status(400).json({ error });
  if (!d.monto) return res.status(400).json({ error: "Escribe el monto que se le cobrará a cada alumno." });
  try {
    const pool = await poolPromise;
    const activos = soloActivosSql(await hayEstatus(pool), "a");
    const leer = (rq) => rq()
      .input("grupo", sql.NVarChar(10), grupo)
      .input("concepto", sql.NVarChar(100), d.concepto)
      .query(`SELECT a.matricula,
                     CASE WHEN EXISTS (SELECT 1 FROM pagos_alumnos p WHERE p.matricula = a.matricula
                                         AND p.concepto = @concepto AND p.estado <> 'Cancelado') THEN 1 ELSE 0 END AS ya_tiene
              FROM alumnos a WHERE a.grupo = @grupo${activos} ORDER BY a.nombre`);
    const cuenta = (filas) => ({ creados: filas.filter((x) => !x.ya_tiene).length, omitidos: filas.filter((x) => x.ya_tiene).length });
    if (req.body?.simular) {
      const r = await leer(() => pool.request());
      return res.json({ ok: true, alumnos: r.recordset.length, ...cuenta(r.recordset) });
    }
    const resultado = await enTransaccion(pool, async (rq) => {
      const filas = (await leer(rq)).recordset;
      const nuevos = filas.filter((x) => !x.ya_tiene);
      if (nuevos.length > TOPE_COBRO_GRUPO) {
        throw Object.assign(new Error("tope"), { tope: true });
      }
      for (const x of nuevos) await insertarPago(rq, req.user, "alumnos", { ...d, matricula: x.matricula });
      return { alumnos: filas.length, ...cuenta(filas) };
    });
    if (!resultado.alumnos) return res.status(404).json({ error: `El grupo ${grupo} no tiene alumnos activos.` });
    res.status(201).json({ ok: true, ...resultado });
  } catch (e) {
    if (e.tope) return res.status(400).json({ error: `Un cobro a grupo puede crear hasta ${TOPE_COBRO_GRUPO} pagos. Revisa el grupo.` });
    falloPago(res, e);
  }
});

/* ---------- Catálogo de conceptos de pago (sql/16-pagos-cuentas.sql) ---------- */
const MSG_FALTA_CONCEPTOS = "Falta el catálogo de conceptos en la base de datos. Ejecuta sql/16-pagos-cuentas.sql en SSMS.";
// Valida un concepto del catálogo: tipo (alumnos o plantel), texto, monto y si está activo.
function leerConcepto(b) {
  const tipo = String(b?.tipo ?? "");
  if (!PAGOS[tipo]) return { error: "Elige si el concepto es de alumnos o del plantel." };
  const concepto = textoCampo(b?.concepto, 100, "el concepto", true);
  if (concepto.error) return concepto;
  const monto = Number(b?.monto);
  if (b?.monto === "" || b?.monto == null || !Number.isFinite(monto) || monto <= 0 || monto > MONTO_MAX) {
    return { error: "Escribe un monto mayor a 0 y hasta $9,999,999.99." };
  }
  return { d: { tipo, concepto: concepto.v, monto: centavos(monto) / 100, activo: b?.activo !== false } };
}

// GET /api/conceptos · admin → { conceptos } (o { falta } si no se ha corrido sql/16)
app.get("/api/conceptos", auth, solo("admin"), async (req, res) => {
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "conceptos_pago"))) return res.json({ falta: MSG_FALTA_CONCEPTOS, conceptos: [] });
    const r = await pool.request()
      .query("SELECT id, tipo, concepto, monto, activo FROM conceptos_pago ORDER BY tipo, activo DESC, concepto");
    res.json({ conceptos: r.recordset.map((x) => ({ ...x, monto: Number(x.monto) })) });
  } catch (e) { fallo(res, e); }
});

// Alta (id = null) y edición de un concepto: las dos rutas de abajo usan esta función.
async function guardarConcepto(req, res, id) {
  const { d, error } = leerConcepto(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "conceptos_pago"))) return res.status(400).json({ error: MSG_FALTA_CONCEPTOS });
    const rq = pool.request()
      .input("tipo", sql.NVarChar(10), d.tipo)
      .input("concepto", sql.NVarChar(100), d.concepto)
      .input("monto", sql.Decimal(10, 2), d.monto)
      .input("activo", sql.Bit, d.activo);
    if (id) {
      const r = await rq.input("id", sql.Int, id).query(
        "UPDATE conceptos_pago SET tipo = @tipo, concepto = @concepto, monto = @monto, activo = @activo WHERE id = @id");
      if (!r.rowsAffected[0]) return res.status(404).json({ error: "Ese concepto ya no existe. Actualiza la lista." });
    } else {
      await rq.query("INSERT INTO conceptos_pago (tipo, concepto, monto, activo) VALUES (@tipo, @concepto, @monto, @activo)");
    }
    res.status(id ? 200 : 201).json({ ok: true });
  } catch (e) {
    if (e.number === 2627 || e.number === 2601) return res.status(409).json({ error: "Ese concepto ya está en el catálogo." });
    fallo(res, e);
  }
}
// POST /api/conceptos y PUT /api/conceptos/:id · admin
app.post("/api/conceptos", auth, solo("admin"), (req, res) => guardarConcepto(req, res, null));
app.put("/api/conceptos/:id", auth, solo("admin"), (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Concepto no válido." });
  guardarConcepto(req, res, id);
});
// Borrar un concepto no toca los pagos: cada pago guarda su propio texto y monto.
// DELETE /api/conceptos/:id · admin
app.delete("/api/conceptos/:id", auth, solo("admin"), async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Concepto no válido." });
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "conceptos_pago"))) return res.status(400).json({ error: MSG_FALTA_CONCEPTOS });
    const r = await pool.request().input("id", sql.Int, id).query("DELETE FROM conceptos_pago WHERE id = @id");
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "Ese concepto ya no existe. Actualiza la lista." });
    res.json({ ok: true });
  } catch (e) { fallo(res, e); }
});

/* ---------- Gastos del plantel ---------- */
// GET /api/pagos/plantel?q=&estado=&desde=&hasta= · admin → lista de gastos del plantel
// (el área se manda como «nombre», igual que el alumno en la otra lista)
app.get("/api/pagos/plantel", auth, solo("admin"), async (req, res) => {
  const rango = rangoPagos(req.query);
  if (rango.error) return res.status(400).json({ error: rango.error });
  try {
    const pool = await poolPromise;
    const r = await filtrosPago(req, pool.request(), rango).query(`
      SELECT TOP (@tope) id, area AS nombre, concepto, monto,
             CONVERT(varchar(10), fecha, 23) AS fecha, estado, COUNT(*) OVER() AS total_filas,
             ${sqlSumasPago("estado", "monto")}
      FROM gastos_plantel
      WHERE (@estado IS NULL OR estado = @estado)
        AND ${sqlRangoPago("fecha")}
        AND (@q IS NULL OR CHARINDEX(@q, area ${SIN_ACENTOS}) > 0 OR CHARINDEX(@q, concepto ${SIN_ACENTOS}) > 0)
      ORDER BY fecha DESC, id DESC`);
    res.json(listaConSumas(r.recordset));
  } catch (e) {
    fallo(res, e);
  }
});

// POST /api/pagos/plantel · admin → registra un gasto del plantel
app.post("/api/pagos/plantel", auth, solo("admin"), async (req, res) => {
  const { d, error } = leerPago("plantel", req.body);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    await crearPago(pool, req.user, "plantel", d);
    res.status(201).json({ ok: true });
  } catch (e) {
    if (e.number === 547) return res.status(400).json({ error: MSG_FALTA_CANCELADO });
    falloPago(res, e);
  }
});

// PUT /api/pagos/plantel/:id · admin → cambia un gasto del plantel
app.put("/api/pagos/plantel/:id", auth, solo("admin"), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Pago no válido." });
  const { d, error } = leerPago("plantel", req.body);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    const r = await cambiarPago(pool, req.user, "plantel", id, d);
    if (r === "no_existe") return res.status(404).json({ error: "No se encontró el pago." });
    res.json({ ok: true });
  } catch (e) {
    if (e.number === 547) return res.status(400).json({ error: MSG_FALTA_CANCELADO });
    falloPago(res, e);
  }
});

// Consulta de la bitácora. Filtros opcionales: tipo (alumnos | plantel), pago_id (con tipo: el historial de un pago),
// q (texto en el usuario, la matrícula o el área y el concepto) y desde / hasta (fechas, inclusive).
// GET /api/pagos/bitacora · admin → historial de cambios, con la lista de campos que cambió cada renglón
app.get("/api/pagos/bitacora", auth, solo("admin"), async (req, res) => {
  const tipo = String(req.query.tipo || "").trim();
  const pagoTxt = String(req.query.pago_id || "").trim();
  const pago = pagoTxt ? idValido(pagoTxt) : null;
  const q = String(req.query.q || "").trim().slice(0, 60);
  const desde = String(req.query.desde || "").trim();
  const hasta = String(req.query.hasta || "").trim();
  if (tipo && !Object.keys(PAGOS).includes(tipo)) return res.status(400).json({ error: "Tipo de pago no válido." });
  if (pagoTxt && (!pago || !tipo)) return res.status(400).json({ error: "Pago no válido." });
  if ((desde && !fechaValida(desde)) || (hasta && !fechaValida(hasta))) {
    return res.status(400).json({ error: "Fecha no válida." });
  }
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input("tipo",  sql.NVarChar(10), tipo || null)
      .input("pago",  sql.Int,          pago)
      .input("q",     sql.NVarChar(60), q || null)
      .input("desde", sql.VarChar(10),  desde || null)
      .input("hasta", sql.VarChar(10),  hasta || null)
      .input("tope",  sql.Int,          TOPE_LISTA)
      .query(`SELECT TOP (@tope) id, CONVERT(varchar(19), fecha_hora, 120) AS cuando, tipo_pago, pago_id,
                     accion, usuario, referencia, antes, despues, COUNT(*) OVER() AS total_filas
              FROM bitacora_pagos
              WHERE (@tipo IS NULL OR tipo_pago = @tipo)
                AND (@pago IS NULL OR pago_id = @pago)
                AND (@q IS NULL OR CHARINDEX(@q, usuario ${SIN_ACENTOS}) > 0 OR CHARINDEX(@q, referencia ${SIN_ACENTOS}) > 0)
                AND (@desde IS NULL OR fecha_hora >= CONVERT(date, @desde, 23))
                AND (@hasta IS NULL OR fecha_hora < DATEADD(DAY, 1, CONVERT(date, @hasta, 23)))
              ORDER BY fecha_hora DESC, id DESC`);
    const lista = listaConTotal(r.recordset);
    res.json({
      ...lista,
      filas: lista.filas.map((x) => ({
        id: x.id,
        fecha_hora: x.cuando,
        tipo: x.tipo_pago,
        pago_id: x.pago_id,
        accion: x.accion,
        usuario: x.usuario,
        referencia: x.referencia,
        cambios: diferenciasPago(leerJson(x.antes), leerJson(x.despues)),
      })),
    });
  } catch (e) {
    if (e.number === 208) return res.status(500).json({ error: MSG_FALTA_BITACORA });
    fallo(res, e);
  }
});

/* ---------- Promoción ---------- */
// Valores permitidos de «tipo» (los mismos que ofrece la pantalla).
const TIPOS_PROMO = [
  "Citas domiciliarias",
  "Pegado de carteles",
  "Entrega de folletos",
  "Perifoneo",
  "Visitas guiadas",
  "Visitas a la escuela secundaria",
  "Otros",
];
// «detalle» solo se usa cuando el tipo es «Otros».
const EVENTOS_OTROS = ["Expo", "Carnaval", "Otro"];
// Permisos de Promoción: ver (área y admin) y escribir (solo el área).
const promo = [auth, solo("promocion", "admin")];
const promoEscribir = [auth, solo("promocion")];

// GET /api/promocion/resumen → cuántas actividades hay de cada tipo
app.get("/api/promocion/resumen", ...promo, async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool
      .request()
      .query("SELECT tipo, COUNT(*) AS total FROM promocion_actividades GROUP BY tipo");
    res.json(r.recordset);
  } catch (e) {
    fallo(res, e);
  }
});

// GET /api/promocion?tipo= → lista de actividades ("Todas" o un tipo)
app.get("/api/promocion", ...promo, async (req, res) => {
  const tipo = String(req.query.tipo || "Todas");
  if (tipo !== "Todas" && !TIPOS_PROMO.includes(tipo)) {
    return res.status(400).json({ error: "Actividad no válida." });
  }
  try {
    const pool = await poolPromise;
    // Las más recientes primero: al pasar del tope se dejan fuera las más viejas (y la pantalla lo avisa), nunca las nuevas.
    const r = await pool
      .request()
      .input("tipo", sql.NVarChar(40), tipo === "Todas" ? null : tipo)
      .input("tope", sql.Int, TOPE_LISTA)
      .query(`SELECT TOP (@tope) id, tipo, detalle, actividad, lugar,
                     CONVERT(varchar(10), fecha, 23) AS fecha, responsable, notas, porcentaje,
                     COUNT(*) OVER() AS total_filas
              FROM promocion_actividades
              WHERE @tipo IS NULL OR tipo = @tipo
              ORDER BY fecha DESC, id DESC`);
    res.json(listaConTotal(r.recordset));
  } catch (e) {
    fallo(res, e);
  }
});

// Devuelve { d } con los datos listos o { error } con un mensaje que dice qué corregir. Los largos son los de las columnas
// (y los maxlength del formulario): un texto más largo da un mensaje claro en lugar de guardarse recortado.
function leerPromo(b) {
  const { tipo, detalle, actividad, fecha, responsable, notas, porcentaje } = b || {};
  const pct = porcentaje === null || porcentaje === undefined || porcentaje === "" ? null : Number(porcentaje);
  if (!TIPOS_PROMO.includes(tipo)) return { error: "Elige el tipo de actividad." };
  if (!fechaValida(String(fecha ?? ""))) return { error: "Escribe una fecha válida." };
  if (pct !== null && (!Number.isInteger(pct) || pct < 0 || pct > 100)) {
    return { error: "El avance debe ser un número entero del 0 al 100." };
  }
  const act = textoCampo(actividad, 150, "la actividad", true);
  const resp = textoCampo(responsable, 80, "el responsable", false);
  const nts = textoCampo(notas, 300, "las notas", false);
  const error = act.error || resp.error || nts.error;
  if (error) return { error };
  return {
    d: {
      tipo,
      detalle: tipo === "Otros" && EVENTOS_OTROS.includes(detalle) ? detalle : null,
      actividad: act.v,
      fecha: String(fecha),
      responsable: resp.v,
      notas: nts.v,
      porcentaje: pct,
    },
  };
}

// Parámetros de una actividad de Promoción.
function datosPromo(request, d) {
  return request
    .input("tipo", sql.NVarChar(40), d.tipo)
    .input("detalle", sql.NVarChar(60), d.detalle)
    .input("actividad", sql.NVarChar(150), d.actividad)
    .input("fecha", sql.NVarChar(10), d.fecha)
    .input("responsable", sql.NVarChar(80), d.responsable)
    .input("notas", sql.NVarChar(300), d.notas)
    .input("porcentaje", sql.Int, d.porcentaje);
}

// POST /api/promocion · promocion → registra una actividad
app.post("/api/promocion", ...promoEscribir, async (req, res) => {
  const { d, error } = leerPromo(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    await datosPromo(pool.request(), d).query(
      `INSERT INTO promocion_actividades (tipo, detalle, actividad, fecha, responsable, notas, porcentaje)
       VALUES (@tipo, @detalle, @actividad, CONVERT(date, @fecha, 23), @responsable, @notas, @porcentaje)`
    );
    res.status(201).json({ ok: true });
  } catch (e) {
    if ([241, 242, 8114].includes(e.number)) {
      return res.status(400).json({ error: "La fecha no es válida." });
    }
    fallo(res, e);
  }
});

// PUT /api/promocion/:id · promocion → edita una actividad
app.put("/api/promocion/:id", ...promoEscribir, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Actividad no válida." });
  const { d, error } = leerPromo(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    const r = await datosPromo(pool.request(), d)
      .input("id", sql.Int, id)
      .query(`UPDATE promocion_actividades
              SET tipo = @tipo, detalle = @detalle, actividad = @actividad,
                  fecha = CONVERT(date, @fecha, 23), responsable = @responsable,
                  notas = @notas, porcentaje = @porcentaje
              WHERE id = @id`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró la actividad." });
    res.json({ ok: true });
  } catch (e) {
    if ([241, 242, 8114].includes(e.number)) {
      return res.status(400).json({ error: "La fecha no es válida." });
    }
    fallo(res, e);
  }
});

// DELETE /api/promocion/:id · promocion
app.delete("/api/promocion/:id", ...promoEscribir, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Actividad no válida." });
  try {
    const pool = await poolPromise;
    const r = await pool.request().input("id", sql.Int, id).query(`DELETE FROM promocion_actividades WHERE id = @id`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró la actividad. Puede que ya se haya eliminado." });
    res.json({ ok: true });
  } catch (e) {
    fallo(res, e);
  }
});

/* ---------- Cursos de Office ---------- */
// Cursos que ofrece Informática y sus permisos.
const CURSOS = ["Word", "Excel", "PowerPoint"];
const infoVer = [auth, solo("informatica", "admin")];
const infoEscribir = [auth, solo("informatica")];

// GET /api/cursos?curso=Word → alumnos inscritos en ese curso
app.get("/api/cursos", ...infoVer, async (req, res) => {
  const curso = String(req.query.curso || "");
  if (!CURSOS.includes(curso)) return res.status(400).json({ error: "Curso no válido." });
  try {
    const pool = await poolPromise;
    // Quién cambió por última vez «Pagó» y «Concluyó», y cuándo (si ya se ejecutó sql/12-rastro-cambios.sql).
    const rastro = (await hayColumnas(pool, "curso_registros", COLS_RASTRO_CURSOS))
      ? `pago_cambio_por, CONVERT(varchar(16), pago_cambio_el, 120) AS pago_cambio_el,
         concluyo_cambio_por, CONVERT(varchar(16), concluyo_cambio_el, 120) AS concluyo_cambio_el`
      : `NULL AS pago_cambio_por, NULL AS pago_cambio_el, NULL AS concluyo_cambio_por, NULL AS concluyo_cambio_el`;
    // Si ya existe la tabla de certificados (sql/14), cada alumno trae si tiene certificado y su folio.
    const conCert = await hayTabla(pool, "curso_certificados");
    const r = await pool
      .request()
      .input("curso", sql.NVarChar(20), curso)
      .input("tope", sql.Int, TOPE_LISTA)
      .query(`SELECT TOP (@tope) r.id, r.curso, CONVERT(varchar(10), r.fecha, 23) AS fecha,
                     r.nombres, r.apellidos, r.correo, r.contrasena, r.semestre, r.concluyo, r.pago, ${rastro},
                     ${conCert ? "c.id AS certificado_id, c.folio AS certificado_folio" : "NULL AS certificado_id, NULL AS certificado_folio"},
                     COUNT(*) OVER() AS total_filas
              FROM curso_registros r
              ${conCert ? "LEFT JOIN curso_certificados c ON c.registro_id = r.id" : ""}
              WHERE r.curso = @curso
              ORDER BY r.fecha DESC, r.id DESC`);
    res.json(listaConTotal(r.recordset));
  } catch (e) {
    fallo(res, e);
  }
});

// Devuelve { d } o { error } con un mensaje que dice qué corregir (largos = columnas de curso_registros).
function leerCurso(b) {
  const { curso, fecha, nombres, apellidos, correo, contrasena, semestre } = b || {};
  const sem = semestre === null || semestre === undefined || semestre === "" ? null : Number(semestre);
  if (!CURSOS.includes(curso)) return { error: "Elige un curso válido." };
  if (!fechaValida(String(fecha ?? ""))) return { error: "Escribe una fecha válida." };
  const n = textoCampo(nombres, 80, "los nombres", true);
  const a = textoCampo(apellidos, 80, "los apellidos", true);
  const c = textoCampo(correo, 120, "el correo", false);
  const pw = textoCampo(contrasena, 100, "la contraseña", false);
  const error = n.error || a.error || c.error || pw.error;
  if (error) return { error };
  if (c.v && !/^\S+@\S+\.\S+$/.test(c.v)) return { error: "El correo no es válido (ejemplo: nombre@dominio.com)." };
  if (sem !== null && (!Number.isInteger(sem) || sem < 1 || sem > 6)) return { error: "El semestre debe ser del 1 al 6." };
  return { d: { curso, fecha: String(fecha), nombres: n.v, apellidos: a.v, correo: c.v, contrasena: pw.v, semestre: sem } };
}

// Parámetros de una inscripción a un curso.
function datosCurso(request, d) {
  return request
    .input("curso", sql.NVarChar(20), d.curso)
    .input("fecha", sql.NVarChar(10), d.fecha)
    .input("nombres", sql.NVarChar(80), d.nombres)
    .input("apellidos", sql.NVarChar(80), d.apellidos)
    .input("correo", sql.NVarChar(120), d.correo)
    .input("contrasena", sql.NVarChar(100), d.contrasena)
    .input("semestre", sql.TinyInt, d.semestre);
}

// POST /api/cursos · informatica → inscribe a un alumno
app.post("/api/cursos", ...infoEscribir, async (req, res) => {
  const { d, error } = leerCurso(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    await datosCurso(pool.request(), d).query(
      `INSERT INTO curso_registros (curso, fecha, nombres, apellidos, correo, contrasena, semestre)
       VALUES (@curso, CONVERT(date, @fecha, 23), @nombres, @apellidos, @correo, @contrasena, @semestre)`
    );
    res.status(201).json({ ok: true });
  } catch (e) {
    if ([241, 242, 8114].includes(e.number)) return res.status(400).json({ error: "La fecha no es válida." });
    fallo(res, e);
  }
});

// PUT /api/cursos/:id · informatica → edita la inscripción (el curso no cambia)
app.put("/api/cursos/:id", ...infoEscribir, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Registro no válido." });
  const { d, error } = leerCurso(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    const r = await datosCurso(pool.request(), d)
      .input("id", sql.Int, id)
      .query(`UPDATE curso_registros
              SET fecha = CONVERT(date, @fecha, 23), nombres = @nombres, apellidos = @apellidos,
                  correo = @correo, contrasena = @contrasena, semestre = @semestre
              WHERE id = @id AND curso = @curso`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró el registro." });
    res.json({ ok: true });
  } catch (e) {
    if ([241, 242, 8114].includes(e.number)) return res.status(400).json({ error: "La fecha no es válida." });
    fallo(res, e);
  }
});

// PATCH /api/cursos/:id/estado · informatica · { campo: "concluyo" | "pago", valor: true | false }
// Marca o desmarca las casillas «Concluyó» y «Pagó».
app.patch("/api/cursos/:id/estado", ...infoEscribir, async (req, res) => {
  const id = Number(req.params.id);
  const { campo, valor } = req.body || {};
  if (!Number.isInteger(id) || id <= 0 || !["concluyo", "pago"].includes(campo) || typeof valor !== "boolean") {
    return res.status(400).json({ error: "Datos no válidos." });
  }
  try {
    const pool = await poolPromise;
    // Un alumno con certificado ya concluyó y pagó el curso (así se registró): no se le puede quitar «Concluyó» ni
    // «Pagó» sin quitar antes el certificado.
    if (!valor && (await hayTabla(pool, "curso_certificados"))) {
      const c = await pool.request().input("id", sql.Int, id)
        .query(`SELECT 1 AS hay FROM curso_certificados WHERE registro_id = @id`);
      if (c.recordset.length) {
        const txt = campo === "pago" ? "pagó" : "concluyó";
        return res.status(409).json({ error: `Este alumno ya tiene certificado registrado. Si ${txt} por error, elimina primero el certificado en «Certificados».` });
      }
    }
    // "campo" ya se comprobó contra una lista fija, así que los nombres de columna no traen datos del usuario.
    // Solo se anota quién y cuándo si el valor de verdad cambia.
    const rastro = (await hayColumnas(pool, "curso_registros", COLS_RASTRO_CURSOS))
      ? `, ${campo}_cambio_por = CASE WHEN ${campo} = @valor THEN ${campo}_cambio_por ELSE @usuario END,
           ${campo}_cambio_el  = CASE WHEN ${campo} = @valor THEN ${campo}_cambio_el ELSE GETDATE() END`
      : "";
    const r = await pool
      .request()
      .input("id", sql.Int, id)
      .input("valor", sql.Bit, valor)
      .input("usuario", sql.NVarChar(50), String(req.user.usuario || "").slice(0, 50))
      .query(`UPDATE curso_registros SET ${campo} = @valor${rastro} WHERE id = @id`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró el registro." });
    res.json({ ok: true, cambio_por: rastro ? req.user.usuario : null });
  } catch (e) {
    fallo(res, e);
  }
});

/* ---------- Ofimática: agenda de sesiones de los cursos ---------- */
// Informática programa las sesiones de Word, Excel y PowerPoint (fecha, horario, tema y lugar) y marca si se dieron o
// se cancelaron. El admin solo consulta. Tabla de sql/14-ofimatica-certificados.sql.
const ESTADOS_SESION = ["Programada", "Realizada", "Cancelada"];

// Texto opcional u obligatorio con su largo máximo (el de la columna): un texto largo da un mensaje claro.
function textoCampo(v, max, nombre, obligatorio) {
  const t = String(v ?? "").trim();
  if (!t) return obligatorio ? { error: `Escribe ${nombre}.` } : { v: null };
  if (t.length > max) return { error: `${nombre[0].toUpperCase() + nombre.slice(1)} puede tener como máximo ${max} caracteres.` };
  return { v: t };
}

// Valida una sesión de la agenda: curso, fecha, horario, tema, lugar, estado y observaciones.
// Cancelar exige escribir el motivo.
function leerSesion(b) {
  const { curso, fecha, inicio, fin, tema, lugar, estado, observaciones } = b || {};
  if (!CURSOS.includes(curso)) return { error: "Elige el curso: Word, Excel o PowerPoint." };
  if (!fechaValida(String(fecha ?? ""))) return { error: "Escribe una fecha válida." };
  if (!HORA_RE.test(String(inicio ?? "")) || !HORA_RE.test(String(fin ?? ""))) {
    return { error: "Escribe la hora de inicio y la de fin (HH:MM)." };
  }
  if (String(fin) <= String(inicio)) return { error: "La hora de fin debe ser después de la hora de inicio." };
  const est = estado === undefined || estado === null || estado === "" ? "Programada" : estado;
  if (!ESTADOS_SESION.includes(est)) return { error: "El estado no es válido. Usa Programada, Realizada o Cancelada." };
  const t = textoCampo(tema, 150, "el tema", true);
  if (t.error) return t;
  const l = textoCampo(lugar, 60, "el lugar", false);
  if (l.error) return l;
  const o = textoCampo(observaciones, 300, "las observaciones", false);
  if (o.error) return o;
  if (est === "Cancelada" && !o.v) return { error: "Escribe en observaciones por qué se canceló la sesión." };
  return { d: { curso, fecha, inicio, fin, tema: t.v, lugar: l.v, estado: est, observaciones: o.v } };
}

// Parámetros de una sesión de la agenda.
function datosSesion(request, d) {
  return request
    .input("curso", sql.NVarChar(20), d.curso)
    .input("fecha", sql.VarChar(10), d.fecha)
    .input("inicio", sql.VarChar(5), d.inicio)
    .input("fin", sql.VarChar(5), d.fin)
    .input("tema", sql.NVarChar(150), d.tema)
    .input("lugar", sql.NVarChar(60), d.lugar)
    .input("estado", sql.NVarChar(12), d.estado)
    .input("observaciones", sql.NVarChar(300), d.observaciones);
}

// curso vacío = todos. Las más recientes primero (la pantalla separa las próximas de las pasadas). Con «fecha», solo las de
// ese día de todos los cursos: la pantalla las usa para avisar si una sesión nueva se cruza con otra.
// GET /api/ofimatica/sesiones?curso=&fecha=
app.get("/api/ofimatica/sesiones", ...infoVer, async (req, res) => {
  const curso = String(req.query.curso || "");
  const fecha = String(req.query.fecha || "").trim() || null;
  if (curso && !CURSOS.includes(curso)) return res.status(400).json({ error: "Curso no válido." });
  if (fecha && !fechaValida(fecha)) return res.status(400).json({ error: "Fecha no válida." });
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "curso_sesiones"))) return res.status(503).json({ error: MSG_FALTA_OFIMATICA });
    const r = await pool
      .request()
      .input("curso", sql.NVarChar(20), curso)
      .input("fecha", sql.VarChar(10), fecha)
      .input("tope", sql.Int, TOPE_LISTA)
      .query(`SELECT TOP (@tope) id, curso, CONVERT(varchar(10), fecha, 23) AS fecha,
                     CONVERT(varchar(5), hora_inicio, 108) AS inicio, CONVERT(varchar(5), hora_fin, 108) AS fin,
                     tema, lugar, estado, observaciones, registrado_por,
                     COUNT(*) OVER() AS total_filas
              FROM curso_sesiones
              WHERE (@curso = '' OR curso = @curso)
                AND (@fecha IS NULL OR fecha = CONVERT(date, @fecha, 23))
              ORDER BY fecha DESC, hora_inicio DESC, id DESC`);
    res.json({ ...listaConTotal(r.recordset), hoy: hoyISO() });
  } catch (e) {
    fallo(res, e);
  }
});

// semanas (opcional, 1 a 20): la misma sesión se programa ese número de semanas seguidas, el mismo día de la semana
// (por ejemplo, todos los martes de 10 a 12 durante 8 semanas). Todas en una transacción.
const MAX_SEMANAS_SESION = 20;
// POST /api/ofimatica/sesiones · informatica → { creadas }
app.post("/api/ofimatica/sesiones", ...infoEscribir, async (req, res) => {
  const s = leerSesion(req.body);
  if (s.error) return res.status(400).json({ error: s.error });
  const semanas = req.body?.semanas == null || req.body.semanas === "" ? 1 : Number(req.body.semanas);
  if (!Number.isInteger(semanas) || semanas < 1 || semanas > MAX_SEMANAS_SESION) {
    return res.status(400).json({ error: `Elige de 1 a ${MAX_SEMANAS_SESION} semanas.` });
  }
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "curso_sesiones"))) return res.status(503).json({ error: MSG_FALTA_OFIMATICA });
    await enTransaccion(pool, async (rq) => {
      for (let i = 0; i < semanas; i++) {
        await datosSesion(rq(), { ...s.d, fecha: sumarDias(s.d.fecha, 7 * i) })
          .input("usuario", sql.NVarChar(50), String(req.user.usuario || "").slice(0, 50))
          .query(`INSERT INTO curso_sesiones (curso, fecha, hora_inicio, hora_fin, tema, lugar, estado, observaciones, registrado_por)
                  VALUES (@curso, CONVERT(date, @fecha, 23), CAST(@inicio AS TIME(0)), CAST(@fin AS TIME(0)),
                          @tema, @lugar, @estado, @observaciones, @usuario)`);
      }
    });
    res.status(201).json({ ok: true, creadas: semanas });
  } catch (e) {
    fallo(res, e);
  }
});

// PUT /api/ofimatica/sesiones/:id · informatica → edita o cambia el estado de una sesión
app.put("/api/ofimatica/sesiones/:id", ...infoEscribir, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Sesión no válida." });
  const s = leerSesion(req.body);
  if (s.error) return res.status(400).json({ error: s.error });
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "curso_sesiones"))) return res.status(503).json({ error: MSG_FALTA_OFIMATICA });
    const r = await datosSesion(pool.request(), s.d)
      .input("id", sql.Int, id)
      .query(`UPDATE curso_sesiones
              SET curso = @curso, fecha = CONVERT(date, @fecha, 23),
                  hora_inicio = CAST(@inicio AS TIME(0)), hora_fin = CAST(@fin AS TIME(0)),
                  tema = @tema, lugar = @lugar, estado = @estado, observaciones = @observaciones
              WHERE id = @id`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró la sesión. Puede que otra persona la haya eliminado." });
    res.json({ ok: true });
  } catch (e) {
    fallo(res, e);
  }
});

// DELETE /api/ofimatica/sesiones/:id · informatica
app.delete("/api/ofimatica/sesiones/:id", ...infoEscribir, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Sesión no válida." });
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "curso_sesiones"))) return res.status(503).json({ error: MSG_FALTA_OFIMATICA });
    const r = await pool.request().input("id", sql.Int, id).query(`DELETE FROM curso_sesiones WHERE id = @id`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró la sesión. Puede que ya se haya eliminado." });
    res.json({ ok: true });
  } catch (e) {
    fallo(res, e);
  }
});

/* ---------- Certificados de los cursos ---------- */
// Un certificado es de un alumno de curso_registros que ya concluyó y pagó el curso; uno por alumno y curso. Se guarda
// su fecha, el folio (opcional, no se repite) y cuándo se le entregó. Tabla de sql/14-ofimatica-certificados.sql.
const MSG_FOLIO_REPETIDO = "Ya hay otro certificado con ese folio. Revisa el número.";
const MSG_YA_CERTIFICADO = "Ese alumno ya tiene certificado registrado en este curso.";

// Valida un certificado: fecha (obligatoria), folio, fecha de entrega y observaciones.
function leerCertificado(b) {
  const { fecha, folio, entregado_el, observaciones } = b || {};
  if (!fechaValida(String(fecha ?? ""))) return { error: "Escribe la fecha del certificado." };
  const ent = entregado_el === undefined || entregado_el === null || entregado_el === "" ? null : String(entregado_el);
  if (ent && !fechaValida(ent)) return { error: "La fecha de entrega no es válida." };
  if (ent && ent < fecha) return { error: "La fecha de entrega no puede ser anterior a la fecha del certificado." };
  const f = textoCampo(folio, 40, "el folio", false);
  if (f.error) return f;
  const o = textoCampo(observaciones, 300, "las observaciones", false);
  if (o.error) return o;
  return { d: { fecha, folio: f.v, entregado_el: ent, observaciones: o.v } };
}

// Parámetros de un certificado.
function datosCertificado(request, d) {
  return request
    .input("fecha", sql.VarChar(10), d.fecha)
    .input("folio", sql.NVarChar(40), d.folio)
    .input("entregado", sql.VarChar(10), d.entregado_el)
    .input("observaciones", sql.NVarChar(300), d.observaciones);
}

// Si el error es por un dato repetido responde 409 (dice si fue el folio o el alumno) y devuelve true.
function errorCertificadoRepetido(res, e) {
  if (e.number !== 2627 && e.number !== 2601) return false;
  res.status(409).json({ error: String(e.message).includes("UX_curso_certificados_folio") ? MSG_FOLIO_REPETIDO : MSG_YA_CERTIFICADO });
  return true;
}

// curso vacío = todos. Los más recientes primero.
// GET /api/certificados?curso=
app.get("/api/certificados", ...infoVer, async (req, res) => {
  const curso = String(req.query.curso || "");
  if (curso && !CURSOS.includes(curso)) return res.status(400).json({ error: "Curso no válido." });
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "curso_certificados"))) return res.status(503).json({ error: MSG_FALTA_CERTIFICADOS });
    const r = await pool
      .request()
      .input("curso", sql.NVarChar(20), curso)
      .input("tope", sql.Int, TOPE_LISTA)
      .query(`SELECT TOP (@tope) c.id, c.registro_id, r.curso, r.nombres, r.apellidos, r.correo, r.semestre,
                     CONVERT(varchar(10), c.fecha, 23) AS fecha, c.folio,
                     CONVERT(varchar(10), c.entregado_el, 23) AS entregado_el, c.observaciones, c.registrado_por,
                     COUNT(*) OVER() AS total_filas
              FROM curso_certificados c
              JOIN curso_registros r ON r.id = c.registro_id
              WHERE @curso = '' OR r.curso = @curso
              ORDER BY c.fecha DESC, c.id DESC`);
    res.json(listaConTotal(r.recordset));
  } catch (e) {
    fallo(res, e);
  }
});

// Alumnos del curso que ya concluyeron y todavía no tienen certificado (con «pago» para avisar a quién le falta pagar).
// GET /api/certificados/candidatos?curso=
app.get("/api/certificados/candidatos", ...infoVer, async (req, res) => {
  const curso = String(req.query.curso || "");
  if (!CURSOS.includes(curso)) return res.status(400).json({ error: "Elige el curso." });
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "curso_certificados"))) return res.status(503).json({ error: MSG_FALTA_CERTIFICADOS });
    const r = await pool
      .request()
      .input("curso", sql.NVarChar(20), curso)
      .input("tope", sql.Int, TOPE_LISTA)
      .query(`SELECT TOP (@tope) r.id, r.nombres, r.apellidos, r.semestre, r.pago,
                     CONVERT(varchar(10), r.fecha, 23) AS fecha, COUNT(*) OVER() AS total_filas
              FROM curso_registros r
              WHERE r.curso = @curso AND r.concluyo = 1
                AND NOT EXISTS (SELECT 1 FROM curso_certificados c WHERE c.registro_id = r.id)
              ORDER BY r.fecha DESC, r.id DESC`);
    res.json(listaConTotal(r.recordset));
  } catch (e) {
    fallo(res, e);
  }
});

// Siguiente folio automático: CERT-<año>-0001, CERT-<año>-0002... (el número sigue al más alto de ese año).
// Es una sugerencia: el folio se puede cambiar, y el índice único de la base impide que se repita.
// GET /api/certificados/siguiente-folio → { folio }
app.get("/api/certificados/siguiente-folio", ...infoEscribir, async (req, res) => {
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "curso_certificados"))) return res.status(503).json({ error: MSG_FALTA_CERTIFICADOS });
    const prefijo = `CERT-${hoyISO().slice(0, 4)}-`;
    const r = await pool.request().input("p", sql.NVarChar(40), prefijo + "%")
      .query("SELECT folio FROM curso_certificados WHERE folio LIKE @p");
    const max = r.recordset.reduce((m, x) => {
      const n = /^CERT-\d{4}-(\d+)$/.exec(x.folio || "");
      return n ? Math.max(m, Number(n[1])) : m;
    }, 0);
    res.json({ folio: prefijo + String(max + 1).padStart(4, "0") });
  } catch (e) { fallo(res, e); }
});

// POST /api/certificados · informatica · { registro_id, fecha, folio?, entregado_el?, observaciones? }
app.post("/api/certificados", ...infoEscribir, async (req, res) => {
  const registroId = idValido((req.body || {}).registro_id);
  if (!registroId) return res.status(400).json({ error: "Elige al alumno." });
  const c = leerCertificado(req.body);
  if (c.error) return res.status(400).json({ error: c.error });
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "curso_certificados"))) return res.status(503).json({ error: MSG_FALTA_CERTIFICADOS });
    const a = await pool.request().input("id", sql.Int, registroId)
      .query(`SELECT concluyo, pago FROM curso_registros WHERE id = @id`);
    if (!a.recordset.length) return res.status(404).json({ error: "No se encontró al alumno en el curso." });
    if (!a.recordset[0].concluyo) return res.status(400).json({ error: "El alumno todavía no concluye el curso. Márcalo como «Concluyó» en la lista del curso." });
    if (!a.recordset[0].pago) return res.status(400).json({ error: "El alumno todavía no paga el curso. Márcalo como «Pagó» en la lista del curso." });
    await datosCertificado(pool.request(), c.d)
      .input("registro", sql.Int, registroId)
      .input("usuario", sql.NVarChar(50), String(req.user.usuario || "").slice(0, 50))
      .query(`INSERT INTO curso_certificados (registro_id, fecha, folio, entregado_el, observaciones, registrado_por)
              VALUES (@registro, CONVERT(date, @fecha, 23), @folio, CONVERT(date, @entregado, 23), @observaciones, @usuario)`);
    res.status(201).json({ ok: true });
  } catch (e) {
    if (errorCertificadoRepetido(res, e)) return;
    fallo(res, e);
  }
});

// PUT /api/certificados/:id · informatica → edita el certificado (por ejemplo, anotar la entrega)
app.put("/api/certificados/:id", ...infoEscribir, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Certificado no válido." });
  const c = leerCertificado(req.body);
  if (c.error) return res.status(400).json({ error: c.error });
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "curso_certificados"))) return res.status(503).json({ error: MSG_FALTA_CERTIFICADOS });
    const r = await datosCertificado(pool.request(), c.d)
      .input("id", sql.Int, id)
      .query(`UPDATE curso_certificados
              SET fecha = CONVERT(date, @fecha, 23), folio = @folio, entregado_el = CONVERT(date, @entregado, 23),
                  observaciones = @observaciones
              WHERE id = @id`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró el certificado. Puede que otra persona lo haya eliminado." });
    res.json({ ok: true });
  } catch (e) {
    if (errorCertificadoRepetido(res, e)) return;
    fallo(res, e);
  }
});

// DELETE /api/certificados/:id · informatica
app.delete("/api/certificados/:id", ...infoEscribir, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Certificado no válido." });
  try {
    const pool = await poolPromise;
    if (!(await hayTabla(pool, "curso_certificados"))) return res.status(503).json({ error: MSG_FALTA_CERTIFICADOS });
    const r = await pool.request().input("id", sql.Int, id).query(`DELETE FROM curso_certificados WHERE id = @id`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró el certificado. Puede que ya se haya eliminado." });
    res.json({ ok: true });
  } catch (e) {
    fallo(res, e);
  }
});

/* =========================================================
   ASISTENCIAS ESCOLARES
   El admin registra las materias (grupo, profesor, días y horas) y los días sin clase.
   El profesor solo ve las materias que tiene asignadas y pasa lista en las fechas que le tocan.
   Los alumnos de una materia son los de su grupo (tabla alumnos).
   ========================================================= */
// Permisos de asistencias: consultar, administrar materias y pasar lista.
const asisVer      = [auth, solo("admin", "profesor")];
const asisAdmin    = [auth, solo("admin")];
const asisProfesor = [auth, solo("profesor")];

// El admin ve todas las materias; el profesor solo las suyas.
const profesorDe = (user) => (user.rol === "admin" ? null : user.id);

const DIAS_NOMBRE = ["", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];
const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;
const HORA_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MES_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_RANGO_DIAS = 92;          // un registro de días sin clase puede cubrir hasta ~3 meses
const MSG_MATERIA_ASIS_REPETIDA = "Ya existe una materia con ese nombre en ese grupo.";
// Los cuatro estados que se guardan en SQL Server y el máximo de alumnos por pase de lista.
const ESTADOS_ASISTENCIA = ["Presente", "Retardo", "Falta", "Justificado"];
const MAX_REGISTROS = 500;
// Fecha de hoy como "aaaa-mm-dd" en la hora local del servidor (el formato en-CA es ese).
// Las fechas se manejan como texto así en todo el archivo: se pueden comparar con < y >.
const hoyISO = () => new Date().toLocaleDateString("en-CA");

/* ---------- Fechas (se calculan aquí, no en SQL, para no depender de la configuración del servidor) ---------- */
// ¿Es "aaaa-mm-dd" y existe en el calendario (entre 2000 y 2100)? "2025-02-30" no pasa.
function fechaValida(s) {
  if (typeof s !== "string" || !FECHA_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  if (y < 2000 || y > 2100) return false;
  const f = new Date(Date.UTC(y, m - 1, d));
  return f.getUTCFullYear() === y && f.getUTCMonth() === m - 1 && f.getUTCDate() === d;
}

// 1 = lunes … 7 = domingo
function diaSemana(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1;
}

// La fecha n días después (n negativo = antes).
function sumarDias(iso, n) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// Días que hay de a hasta b.
const diasEntre = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
// 28 a 31, a partir de "aaaa-mm".
const ultimoDiaDelMes = (mes) => {
  const [y, m] = mes.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
// "2025-03-09" → "09/03/2025"
const fechaCorta = (iso) => iso.split("-").reverse().join("/");

/* ---------- Qué pasa en cada fecha de una materia ---------- */
// ctx = { horario: Map(día 1-7 → {inicio, fin}), sinClase: Map(fecha → motivo),
//         sesiones: Map(fecha → resumen), inicio: "aaaa-mm-dd", hoy: "aaaa-mm-dd" }
// Estados: registrada · sin_clase · clase (todavía no llega) · pendiente (ya toca pasar lista)
function estadoDia(fecha, ctx) {
  const h = ctx.horario.get(diaSemana(fecha)) || null;
  if (ctx.sesiones.has(fecha)) return { estado: "registrada", horario: h };
  if (fecha < ctx.inicio) return { estado: "sin_clase", motivo: "La materia inicia el " + fechaCorta(ctx.inicio) };
  const motivo = ctx.sinClase.get(fecha);
  if (motivo !== undefined) return { estado: "sin_clase", motivo };
  if (!h) return { estado: "sin_clase", motivo: "La materia no tiene clase ese día de la semana" };
  return { estado: fecha > ctx.hoy ? "clase" : "pendiente", horario: h };
}

// null = se puede pasar lista (crear el pase o corregir el que ya existe); si no, el motivo.
function motivoNoDisponible(fecha, ctx) {
  if (fecha > ctx.hoy) return "No se puede pasar lista en una fecha futura.";
  const e = estadoDia(fecha, ctx);
  if (e.estado === "sin_clase") return `Ese día no hay clase (${e.motivo}).`;
  return null;
}

// Trae lo necesario para saber qué pasa entre dos fechas (inclusive) en una materia.
async function contextoMateria(pool, materia, desde, hasta) {
  const rango = (rq) => rq.input("desde", sql.VarChar(10), desde).input("hasta", sql.VarChar(10), hasta);
  const conRastro = await hayColumnas(pool, "lista_sesiones", COLS_RASTRO_PASES);
  const [h, d, s] = await Promise.all([
    pool.request().input("id", sql.Int, materia.id)
      .query(`SELECT dia_semana, CONVERT(varchar(5), hora_inicio, 108) AS inicio,
                     CONVERT(varchar(5), hora_fin, 108) AS fin
              FROM horarios WHERE materia_id = @id`),
    rango(pool.request())
      .query(`SELECT CONVERT(varchar(10), fecha, 23) AS fecha, motivo
              FROM dias_sin_clase
              WHERE fecha BETWEEN CONVERT(date, @desde, 23) AND CONVERT(date, @hasta, 23)`),
    rango(pool.request()).input("id", sql.Int, materia.id)
      .query(`SELECT CONVERT(varchar(10), s.fecha, 23) AS fecha, s.id AS sesion_id,
                     CONVERT(varchar(16), s.fecha_registro, 120) AS registrado,
                     ${conRastro ? "CONVERT(varchar(16), s.corregido_el, 120)" : "NULL"} AS corregido_el,
                     ${conRastro ? "s.corregido_por" : "NULL"} AS corregido_por,
                     COUNT(a.id) AS total,
                     COUNT(CASE WHEN a.estado = 'Presente'    THEN 1 END) AS presentes,
                     COUNT(CASE WHEN a.estado = 'Retardo'     THEN 1 END) AS retardos,
                     COUNT(CASE WHEN a.estado = 'Falta'       THEN 1 END) AS faltas,
                     COUNT(CASE WHEN a.estado = 'Justificado' THEN 1 END) AS justificados
              FROM lista_sesiones s
              LEFT JOIN lista_asistencias a ON a.sesion_id = s.id
              WHERE s.materia_id = @id
                AND s.fecha BETWEEN CONVERT(date, @desde, 23) AND CONVERT(date, @hasta, 23)
              GROUP BY s.id, s.fecha, s.fecha_registro${conRastro ? ", s.corregido_el, s.corregido_por" : ""}`),
  ]);
  return {
    horario:  new Map(h.recordset.map(x => [x.dia_semana, { inicio: x.inicio, fin: x.fin }])),
    sinClase: new Map(d.recordset.map(x => [x.fecha, x.motivo])),
    sesiones: new Map(s.recordset.map(x => [x.fecha, x])),
    inicio:   materia.fecha_inicio,
    hoy:      hoyISO(),
  };
}

// La materia, solo si el usuario puede usarla (el profesor: asignada a él y activa).
async function materiaPermitida(pool, req, id) {
  const r = await pool.request()
    .input("id",  sql.Int, id)
    .input("uid", sql.Int, profesorDe(req.user))
    .query(`SELECT m.id, m.nombre, m.grupo, m.profesor_id, u.usuario AS profesor, m.activa,
                   CONVERT(varchar(10), m.fecha_inicio, 23) AS fecha_inicio
            FROM materias m
            LEFT JOIN usuarios u ON u.id = m.profesor_id
            WHERE m.id = @id AND (@uid IS NULL OR (m.profesor_id = @uid AND m.activa = 1))`);
  return r.recordset[0] || null;
}

// Solo los alumnos activos: los dados de baja o egresados ya no salen en las listas de su grupo.
async function alumnosDelGrupo(pool, grupo) {
  const activos = soloActivosSql(await hayEstatus(pool));
  const r = await pool.request()
    .input("grupo", sql.NVarChar(10), grupo)
    .query(`SELECT matricula, nombre FROM alumnos WHERE grupo = @grupo${activos} ORDER BY nombre`);
  return r.recordset;
}

// Lista del pase. Sin guardar: los alumnos activos del grupo, todos "Presente". Ya guardado: lo que se registró (aunque el
// alumno cambiara de grupo o ya no esté activo, así no se pierde) más los alumnos activos del grupo que no estaban en ese
// pase, con guardado: false y sin estado: la pantalla los muestra aparte y solo entran si el profesor les marca asistencia
// (si no, corregir un pase viejo agregaría como «Presente» a alumnos que se dieron de alta después).
async function alumnosDelPase(pool, grupo, sesionId) {
  const activos = soloActivosSql(await hayEstatus(pool));
  const [g, s] = await Promise.all([
    pool.request().input("grupo", sql.NVarChar(10), grupo)
      .query(`SELECT matricula, nombre FROM alumnos WHERE grupo = @grupo${activos}`),
    sesionId
      ? pool.request().input("sid", sql.Int, sesionId)
          .query(`SELECT x.matricula, a.nombre, x.estado
                  FROM lista_asistencias x
                  JOIN alumnos a ON a.matricula = x.matricula
                  WHERE x.sesion_id = @sid`)
      : Promise.resolve({ recordset: [] }),
  ]);
  const estadoNuevo = sesionId ? null : "Presente";
  const lista = new Map(g.recordset.map(a =>
    [a.matricula, { matricula: a.matricula, nombre: a.nombre, estado: estadoNuevo, guardado: false }]));
  s.recordset.forEach(x =>
    lista.set(x.matricula, { matricula: x.matricula, nombre: x.nombre, estado: x.estado, guardado: true }));
  return [...lista.values()].sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
}

// Un id que llega por la URL o en el cuerpo: devuelve el entero positivo, o null si no lo es.
const idValido = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

// Varias sentencias como una sola transacción: si algo falla no se guarda nada.
// trabajo(rq) recibe una función: cada rq() es una consulta nueva dentro de la transacción.
// Devuelve lo que devuelva trabajo. Para cancelar a propósito, basta con lanzar un error dentro.
async function enTransaccion(pool, trabajo) {
  const tx = pool.transaction();
  await tx.begin();
  try {
    const resultado = await trabajo(() => tx.request());
    await tx.commit();
    return resultado;
  } catch (e) {
    try { await tx.rollback(); } catch (_) { /* el servidor ya la había revertido */ }
    throw e;
  }
}

/* ---------- Quién registró cada pase de lista ---------- */
// lista_sesiones.registrado_por es la cuenta del profesor que guardó el pase. Cuando esa cuenta se elimina, la base deja
// registrado_por en NULL (llave ON DELETE SET NULL de sql/08-eliminar-profesores.sql) y el nombre se conserva en
// lista_sesiones.registrado_por_nombre, que se llena justo antes de borrar la cuenta. Así el pase sigue diciendo quién lo
// pasó. Si el script todavía no se ejecutó esa columna no existe: todo funciona como antes, salvo que no se pueden
// eliminar cuentas que ya registraron pases (el servidor lo explica).
const hayNombreRegistro = (pool) => hayColumnas(pool, "lista_sesiones", ["registrado_por_nombre"]);

// Fragmentos fijos de SQL (sin datos del usuario) según exista o no la columna del nombre guardado.
const nombreGuardadoSql = (con) => (con ? "s.registrado_por_nombre" : "CAST(NULL AS NVARCHAR(50))");

// Profesor de un pase: la cuenta si todavía existe; si ya se eliminó, el nombre que quedó guardado (profesor_eliminado
// = true); y si ni el nombre quedó, profesor = null (la pantalla muestra «Cuenta no encontrada o eliminada»).
function conProfesorDelPase(f) {
  const { profesor_cuenta, profesor_guardado, ...resto } = f;
  return { ...resto, profesor: profesor_cuenta || profesor_guardado || null, profesor_eliminado: !profesor_cuenta };
}

/* ---------- De qué materia es cada pase ---------- */
// lista_sesiones.materia_id es la materia del pase. Cuando la materia se elimina el pase NO se borra: conserva ese número
// (ya sin materia) y lista_sesiones.materia_nombre / materia_grupo, que se llenan en la misma transacción que borra la
// materia (sql/09-eliminar-materias.sql quita la llave foránea que lo impedía y agrega esas dos columnas). Así
// «Asistencias registradas» sigue diciendo de qué materia era cada pase, con la nota «materia eliminada». Si el script
// todavía no se ejecutó esas columnas no existen: todo funciona como antes, salvo que no se pueden eliminar materias que
// ya tienen pases de lista (el servidor lo explica).
const hayMateriaGuardada = (pool) => hayColumnas(pool, "lista_sesiones", ["materia_nombre", "materia_grupo"]);

// Nombre y grupo guardados en el pase (alias s = lista_sesiones), según exista o no lo que agrega el script.
// Son fragmentos fijos de SQL, sin datos del usuario.
const materiaGuardadaSql = (con) => ({
  nombre: con ? "s.materia_nombre" : "CAST(NULL AS NVARCHAR(100))",
  grupo:  con ? "s.materia_grupo"  : "CAST(NULL AS NVARCHAR(10))",
});
// Las mismas dos columnas, para el GROUP BY de las consultas que agrupan por pase.
const groupByMateriaGuardadaSql = (con) => (con ? ", s.materia_nombre, s.materia_grupo" : "");

// Materia de un pase: la materia si todavía existe; si ya se eliminó, el nombre y el grupo que quedaron guardados
// (materia_eliminada = true); y si ni eso quedó, null (la pantalla muestra «Materia eliminada»).
function conMateriaDelPase(f) {
  const { materia_viva, materia_guardada, grupo_vivo, grupo_guardado, materia_eliminada, ...resto } = f;
  return {
    ...resto,
    materia: materia_viva || materia_guardada || null,
    grupo: grupo_vivo || grupo_guardado || null,
    materia_eliminada: !!materia_eliminada,
  };
}
// Completa un pase con su profesor y su materia, existan todavía o no.
const datosDelPase = (f) => conMateriaDelPase(conProfesorDelPase(f));

/* ---------- Catálogos para los formularios del admin ---------- */
// GET /api/asistencias/grupos · admin → [{ grupo, alumnos }]
app.get("/api/asistencias/grupos", ...asisAdmin, async (req, res) => {
  try {
    const pool = await poolPromise;
    // Grupos con alumnos activos (los de baja o egresados no cuentan).
    const activos = soloActivosSql(await hayEstatus(pool));
    const r = await pool.request()
      .query(`SELECT grupo, COUNT(*) AS alumnos FROM alumnos WHERE 1 = 1${activos} GROUP BY grupo ORDER BY grupo`);
    res.json(r.recordset);
  } catch (e) { fallo(res, e); }
});

// GET /api/asistencias/profesores · admin → [{ id, usuario, activa }]
app.get("/api/asistencias/profesores", ...asisAdmin, async (req, res) => {
  try {
    const pool = await poolPromise;
    // "activa" = la cuenta no está desactivada de ninguna de las dos formas (ver «Cuentas desactivadas» arriba).
    const r = await pool.request()
      .query(`SELECT id, usuario,
                     CASE WHEN ${SQL_CUENTA_ACTIVA} THEN 1 ELSE 0 END AS activa
              FROM usuarios WHERE rol = 'profesor' ORDER BY usuario`);
    res.json(r.recordset.map(p => ({ id: p.id, usuario: p.usuario, activa: !!p.activa })));
  } catch (e) { fallo(res, e); }
});

/* ---------- Cuentas de profesores ---------- */
// El admin las crea, les cambia la contraseña, las desactiva y las elimina desde la pestaña «Profesores»
// (antes: node crear-usuario.js ... profesor). El rol siempre es "profesor" (estas rutas no sirven para
// tocar otros roles) y la contraseña se guarda cifrada con bcrypt, igual que en crear-usuario.js,
// así que el login funciona igual con ambas.
// Las reglas del usuario (USUARIO_RE) y de la contraseña (errorContrasena) son las mismas para todas las cuentas, se creen
// aquí, en «Usuarios» o con crear-usuario.js: están en reglas-cuentas.js.

// Aviso cuando una cuenta de profesor todavía tiene materias asignadas (al eliminarla o al cambiarle el rol).
function msgProfesorConMaterias(usuario, n, accion) {
  return `No se puede ${accion} ${usuario}: todavía tiene ${n === 1 ? "1 materia asignada" : `${n} materias asignadas`}. `
    + "Asígnalas a otro profesor en «Asistencias escolares» → «Materias y horarios» y vuelve a intentarlo.";
}

// POST /api/asistencias/profesores · admin → crea una cuenta de profesor
app.post("/api/asistencias/profesores", ...asisAdmin, async (req, res) => {
  const b = req.body || {};
  const usuario = String(b.usuario ?? "").trim();
  const contrasena = String(b.contrasena ?? "");
  if (!usuario || !contrasena) return res.status(400).json({ error: "Escribe el usuario y la contraseña." });
  if (!USUARIO_RE.test(usuario)) return res.status(400).json({ error: MSG_USUARIO });
  const malaContrasena = errorContrasena(contrasena);
  if (malaContrasena) return res.status(400).json({ error: malaContrasena });
  try {
    const hash = await bcrypt.hash(contrasena, 10);
    const pool = await poolPromise;
    const t = await temporal(pool, b);
    await t.input(pool.request()
      .input("u", sql.NVarChar(50),  usuario)
      .input("h", sql.NVarChar(200), hash))
      .query(`INSERT INTO usuarios (usuario, contrasena_hash, rol${t.col}) VALUES (@u, @h, 'profesor'${t.val})`);
    res.status(201).json({ ok: true, usuario });
  } catch (e) {
    // usuarios.usuario es UNIQUE (no distingue mayúsculas): "Prof.Lopez" y "prof.lopez" son el mismo usuario.
    if (e.number === 2627 || e.number === 2601) {
      return res.status(400).json({ error: "Ese usuario ya existe. Elige otro." });
    }
    if (e.number === 547) {
      return res.status(400).json({ error: "La base de datos todavía no acepta el rol profesor. Ejecuta sql/07-asistencias.sql en SSMS." });
    }
    fallo(res, e);
  }
});

// Cambiar la contraseña de un profesor. Si la cuenta está desactivada sigue desactivada (solo cambia la
// contraseña). Al cambiarla se cierra la sesión que el profesor tuviera abierta (ver sesionVigente).
// PUT /api/asistencias/profesores/:id/contrasena · admin
app.put("/api/asistencias/profesores/:id/contrasena", ...asisAdmin, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Profesor no válido." });
  const contrasena = String((req.body || {}).contrasena ?? "");
  if (!contrasena) return res.status(400).json({ error: "Escribe la nueva contraseña." });
  const malaContrasena = errorContrasena(contrasena);
  if (malaContrasena) return res.status(400).json({ error: malaContrasena });
  try {
    const hash = await bcrypt.hash(contrasena, 10);
    const pool = await poolPromise;
    const t = await temporal(pool, req.body);
    const r = await t.input(pool.request()
      .input("id", sql.Int, id)
      .input("h", sql.NVarChar(200), hash))
      .query(`UPDATE usuarios
              SET contrasena_hash = CASE WHEN LEFT(contrasena_hash, 1) = '!' THEN '!' + @h ELSE @h END${t.set}
              WHERE id = @id AND rol = 'profesor'`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "Ese profesor ya no existe. Actualiza la lista." });
    res.json({ ok: true });
  } catch (e) { fallo(res, e); }
});

// Desactivar (activa:false) o volver a activar (activa:true) una cuenta de profesor. Es reversible: no se
// borra nada, así que sus materias y los pases de lista que ya pasó se conservan. Pedir el estado en el que
// la cuenta ya está no cambia nada (no se acumulan marcas), y desactivar cierra sus sesiones abiertas. Se cambian las
// dos marcas a la vez (usuarios.activo y la "!"), así la cuenta se ve igual en la pantalla «Usuarios».
// PATCH /api/asistencias/profesores/:id/estado · admin · { activa }
app.patch("/api/asistencias/profesores/:id/estado", ...asisAdmin, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Profesor no válido." });
  const activa = (req.body || {}).activa;
  if (typeof activa !== "boolean") {
    return res.status(400).json({ error: "Indica si la cuenta debe quedar activa o desactivada." });
  }
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input("id", sql.Int, id)
      .input("activa", sql.Bit, activa)
      .query(`UPDATE usuarios
              SET activo = @activa, contrasena_hash = ${SQL_MARCA_SEGUN_ACTIVA}
              WHERE id = @id AND rol = 'profesor'`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "Ese profesor ya no existe. Actualiza la lista." });
    res.json({ ok: true, activa });
  } catch (e) { fallo(res, e); }
});

// Eliminar una cuenta para siempre (desde «Usuarios» cualquiera; desde «Profesores» solo las de profesor). Solo se pueden
// eliminar las que YA están desactivadas (así una cuenta en uso no se borra por accidente) y que no tengan materias
// asignadas (materias.profesor_id: primero hay que pasárselas a otro profesor). Los pases de lista que haya registrado
// NO impiden eliminarla: se conservan y siguen mostrando su nombre (ver hayNombreRegistro). El nombre se guarda en cada
// uno de sus pases y la cuenta se borra en la misma transacción: o pasa todo o no pasa nada. Las condiciones van dentro
// de las propias sentencias, así no se borra una cuenta que justo en ese momento alguien activó o a la que le acaban de
// asignar una materia. Lo demás que registró (bitácora de pagos, cursos, certificados) guarda el nombre como texto y
// no se toca.
// Se lanza dentro de una transacción para revertirla cuando el borrado no encontró nada que borrar.
class NadaQueEliminar extends Error {}

// Averigua por qué no se pudo eliminar la cuenta, para explicárselo al admin. porLlave = la base rechazó el borrado
// con el error 547 (llave foránea).
async function motivoNoEliminada(pool, id, porLlave, soloProfesor) {
  const q = await pool.request()
    .input("id", sql.Int, id)
    .query(`SELECT usuario,
                   CASE WHEN ${SQL_CUENTA_ACTIVA} THEN 1 ELSE 0 END AS activa,
                   (SELECT COUNT(*) FROM materias WHERE profesor_id = @id) AS materias,
                   (SELECT COUNT(*) FROM lista_sesiones WHERE registrado_por = @id) AS pases
            FROM usuarios WHERE id = @id ${soloProfesor ? "AND rol = 'profesor'" : ""}`);
  const f = q.recordset[0];
  if (!f) return [404, (soloProfesor ? "Ese profesor" : "Esa cuenta") + " ya no existe. Actualiza la lista."];
  if (f.activa) {
    return [400, `Primero desactiva la cuenta de ${f.usuario}: solo se pueden eliminar las cuentas desactivadas.`];
  }
  if (f.materias) return [400, msgProfesorConMaterias(f.usuario, f.materias, "eliminar la cuenta de")];
  // Está desactivada y sin materias, pero la base no la dejó borrar. Si tiene pases de lista, lo más probable es que la
  // llave de lista_sesiones.registrado_por todavía sea la de antes (sin ON DELETE SET NULL): falta ejecutar el script.
  if (porLlave) {
    return f.pases
      ? [400, `No se pudo eliminar la cuenta de ${f.usuario}: la base de datos todavía no puede conservar los pases de lista que registró. Ejecuta sql/08-eliminar-profesores.sql en SSMS (una sola vez y completo: Ctrl+A y F5) y vuelve a intentarlo.`]
      : [400, `No se pudo eliminar la cuenta de ${f.usuario}: la base de datos la tiene ligada a otros registros.`];
  }
  // La cuenta cambió justo entre las dos consultas (por ejemplo, alguien la activó): que se actualice la lista.
  return [409, "La cuenta cambió mientras se eliminaba. Actualiza la lista e inténtalo otra vez."];
}

// Responde { ok, pases } (pases de lista que conservan su nombre) o el error que explica por qué no se eliminó.
async function eliminarCuenta(req, res, soloProfesor) {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: soloProfesor ? "Profesor no válido." : "Usuario no válido." });
  if (id === req.user.id) return res.status(400).json({ error: "No puedes eliminar tu propia cuenta." });
  const deRol = soloProfesor ? "AND rol = 'profesor'" : "";
  let pool;
  try {
    pool = await poolPromise;
    const conNombre = await hayNombreRegistro(pool);
    const pases = await enTransaccion(pool, async (rq) => {
      let conservados = 0;
      if (conNombre) {
        // Antes de borrar la cuenta, su nombre se queda escrito en cada pase que registró (con las mismas
        // condiciones que el DELETE de abajo: solo se toca si la cuenta se va a poder eliminar).
        const g = await rq()
          .input("id", sql.Int, id)
          .query(`UPDATE lista_sesiones
                     SET registrado_por_nombre = (SELECT u.usuario FROM usuarios u WHERE u.id = lista_sesiones.registrado_por)
                   WHERE registrado_por = @id
                     AND EXISTS (SELECT 1 FROM usuarios WHERE id = @id ${deRol} AND ${SQL_CUENTA_INACTIVA})
                     AND NOT EXISTS (SELECT 1 FROM materias WHERE profesor_id = @id)`);
        conservados = g.rowsAffected[0];
      }
      // La llave de lista_sesiones.registrado_por es ON DELETE SET NULL: los pases quedan sin cuenta, no se borran.
      const r = await rq()
        .input("id", sql.Int, id)
        .query(`DELETE FROM usuarios
                WHERE id = @id ${deRol} AND ${SQL_CUENTA_INACTIVA}
                  AND NOT EXISTS (SELECT 1 FROM materias WHERE profesor_id = @id)`);
      if (!r.rowsAffected[0]) throw new NadaQueEliminar();   // se revierte también el nombre que se acababa de guardar
      return conservados;
    });
    res.json({ ok: true, pases });
  } catch (e) {
    const porLlave = e.number === 547;
    if (!(e instanceof NadaQueEliminar) && !porLlave) return fallo(res, e);
    try {
      const [estado, error] = await motivoNoEliminada(pool, id, porLlave, soloProfesor);
      res.status(estado).json({ error });
    } catch (e2) {
      fallo(res, e2);
    }
  }
}

// DELETE /api/asistencias/profesores/:id · admin
app.delete("/api/asistencias/profesores/:id", ...asisAdmin, (req, res) => eliminarCuenta(req, res, true));

/* ---------- Materias y horarios ---------- */
// dias: [{ dia: 1-7, inicio: "HH:MM", fin: "HH:MM" }]. Sin "dias" no se toca el horario.
function leerHorario(dias) {
  if (dias === undefined || dias === null) return { dias: null };
  if (!Array.isArray(dias) || dias.length > 7) return { error: "El horario no es válido." };
  const vistos = new Set();
  const lista = [];
  for (const x of dias) {
    const dia = Number(x && x.dia);
    const inicio = String((x && x.inicio) || "");
    const fin = String((x && x.fin) || "");
    if (!Number.isInteger(dia) || dia < 1 || dia > 7) return { error: "Día de la semana no válido." };
    if (vistos.has(dia)) return { error: "Hay un día repetido en el horario." };
    if (!HORA_RE.test(inicio) || !HORA_RE.test(fin)) {
      return { error: `Escribe la hora de inicio y de fin del ${DIAS_NOMBRE[dia]}.` };
    }
    if (fin <= inicio) return { error: `El ${DIAS_NOMBRE[dia]} la hora de fin debe ser después de la de inicio.` };
    vistos.add(dia);
    lista.push({ dia, inicio, fin });
  }
  return { dias: lista };
}

// Valida el formulario de una materia. esAlta: al registrar es obligatorio el horario y la fecha de
// inicio vacía es hoy.
function leerMateriaAsis(b, esAlta) {
  const { nombre, grupo, profesor_id, fecha_inicio, activa, dias } = b || {};
  const texto = (v) => String(v ?? "").trim().replace(/\s+/g, " ");
  const n = texto(nombre);
  const g = texto(grupo);
  if (n.length < 2) return { error: "Escribe el nombre de la materia." };
  if (n.length > 100) return { error: "El nombre de la materia puede tener como máximo 100 caracteres." };
  if (!g) return { error: "Elige el grupo de la materia." };
  if (g.length > 10) return { error: "El grupo puede tener como máximo 10 caracteres (ejemplo: 5A)." };
  let pid = null;
  if (profesor_id !== null && profesor_id !== undefined && profesor_id !== "") {
    pid = idValido(profesor_id);
    if (!pid) return { error: "El profesor elegido no es válido." };
  }
  let inicio = String(fecha_inicio ?? "").trim();
  if (!inicio && esAlta) inicio = hoyISO();
  if (!fechaValida(inicio)) return { error: "Escribe la fecha en que inician las clases." };
  const h = leerHorario(dias);
  if (h.error) return { error: h.error };
  // Una materia necesita al menos un día de clase. Al editar, "dias" solo llega si se cambia el horario.
  if (esAlta ? !(h.dias && h.dias.length) : (h.dias && h.dias.length === 0)) {
    return { error: "Marca al menos un día de clase con su horario." };
  }
  return {
    d: { nombre: n, grupo: g, profesor_id: pid, inicio, activa: activa === undefined ? true : !!activa, dias: h.dias },
  };
}

// Parámetros de una materia.
function datosMateriaAsis(request, d) {
  return request
    .input("nombre", sql.NVarChar(100), d.nombre)
    .input("grupo",  sql.NVarChar(10),  d.grupo)
    .input("pid",    sql.Int,           d.profesor_id)
    .input("inicio", sql.VarChar(10),   d.inicio)
    .input("activa", sql.Bit,           d.activa);
}

// Un renglón por día de la semana; quien llama ya está dentro de la transacción.
async function guardarHorario(rq, materiaId, dias) {
  for (const x of dias) {
    await rq()
      .input("m", sql.Int,        materiaId)
      .input("d", sql.TinyInt,    x.dia)
      .input("i", sql.VarChar(5), x.inicio)
      .input("f", sql.VarChar(5), x.fin)
      .query(`INSERT INTO horarios (materia_id, dia_semana, hora_inicio, hora_fin)
              VALUES (@m, @d, CAST(@i AS TIME(0)), CAST(@f AS TIME(0)))`);
  }
}

// La cuenta elegida para una materia tiene que existir y ser de profesor (pudieron cambiarle el rol o eliminarla).
const MSG_NO_ES_PROFESOR = "La cuenta elegida ya no existe o ya no es de profesor. Elige otro profesor o déjala «Sin asignar».";
async function esProfesor(pool, id) {
  const r = await pool.request().input("id", sql.Int, id)
    .query(`SELECT id FROM usuarios WHERE id = @id AND rol = 'profesor'`);
  return r.recordset.length > 0;
}

// GET /api/asistencias/materias → materias con su horario y totales (el profesor solo las suyas)
app.get("/api/asistencias/materias", ...asisVer, async (req, res) => {
  const uid = profesorDe(req.user);
  try {
    const pool = await poolPromise;
    const activos = soloActivosSql(await hayEstatus(pool), "a");
    const m = await pool.request().input("uid", sql.Int, uid)
      .query(`SELECT m.id, m.nombre, m.grupo, m.profesor_id, u.usuario AS profesor, m.activa,
                     CONVERT(varchar(10), m.fecha_inicio, 23) AS fecha_inicio,
                     (SELECT COUNT(*) FROM alumnos a WHERE a.grupo = m.grupo${activos}) AS total_alumnos,
                     (SELECT COUNT(*) FROM lista_sesiones s WHERE s.materia_id = m.id) AS total_sesiones
              FROM materias m
              LEFT JOIN usuarios u ON u.id = m.profesor_id
              WHERE @uid IS NULL OR (m.profesor_id = @uid AND m.activa = 1)
              ORDER BY m.grupo, m.nombre`);
    const h = await pool.request().input("uid", sql.Int, uid)
      .query(`SELECT h.materia_id, h.dia_semana, CONVERT(varchar(5), h.hora_inicio, 108) AS inicio,
                     CONVERT(varchar(5), h.hora_fin, 108) AS fin
              FROM horarios h
              JOIN materias m ON m.id = h.materia_id
              WHERE @uid IS NULL OR (m.profesor_id = @uid AND m.activa = 1)
              ORDER BY h.materia_id, h.dia_semana`);
    const porMateria = new Map();
    h.recordset.forEach(x => {
      if (!porMateria.has(x.materia_id)) porMateria.set(x.materia_id, []);
      porMateria.get(x.materia_id).push({ dia: x.dia_semana, inicio: x.inicio, fin: x.fin });
    });
    res.json(m.recordset.map(x => ({ ...x, activa: !!x.activa, horario: porMateria.get(x.id) || [] })));
  } catch (e) { fallo(res, e); }
});

// POST /api/asistencias/materias · admin → { id }
app.post("/api/asistencias/materias", ...asisAdmin, async (req, res) => {
  const { d, error } = leerMateriaAsis(req.body, true);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    if (d.profesor_id && !(await esProfesor(pool, d.profesor_id))) {
      return res.status(400).json({ error: MSG_NO_ES_PROFESOR });
    }
    // Materia y horario en una sola transacción: o se guarda todo o nada.
    const id = await enTransaccion(pool, async (rq) => {
      const r = await datosMateriaAsis(rq(), d)
        .query(`INSERT INTO materias (nombre, grupo, profesor_id, fecha_inicio, activa)
                OUTPUT INSERTED.id
                VALUES (@nombre, @grupo, @pid, CONVERT(date, @inicio, 23), @activa)`);
      const nuevo = r.recordset[0].id;
      await guardarHorario(rq, nuevo, d.dias || []);
      return nuevo;
    });
    res.status(201).json({ ok: true, id });
  } catch (e) {
    if (e.number === 2627 || e.number === 2601) return res.status(400).json({ error: MSG_MATERIA_ASIS_REPETIDA });
    fallo(res, e);
  }
});

// Copia una materia (nombre, horario y fecha de inicio) a otros grupos. profesor_id: el de las copias (null = sin asignar),
// porque el mismo profesor normalmente no puede dar la misma hora en dos grupos. Los grupos que ya tienen una materia
// con ese nombre se saltan. Todo en una transacción.
// POST /api/asistencias/materias/:id/copiar · admin · { grupos: [...], profesor_id? } → { creadas, saltadas }
app.post("/api/asistencias/materias/:id/copiar", ...asisAdmin, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Materia no válida." });
  const grupos = Array.isArray(req.body?.grupos) ? [...new Set(req.body.grupos.map((g) => String(g).trim()))] : [];
  if (!grupos.length) return res.status(400).json({ error: "Elige al menos un grupo." });
  if (grupos.length > 50 || grupos.some((g) => !g || g.length > 10)) return res.status(400).json({ error: "Hay un grupo que no es válido." });
  let pid = null;
  if (req.body?.profesor_id != null && req.body.profesor_id !== "") {
    pid = idValido(req.body.profesor_id);
    if (!pid) return res.status(400).json({ error: "El profesor elegido no es válido." });
  }
  try {
    const pool = await poolPromise;
    if (pid && !(await esProfesor(pool, pid))) return res.status(400).json({ error: MSG_NO_ES_PROFESOR });
    const resultado = await enTransaccion(pool, async (rq) => {
      const m = (await rq().input("id", sql.Int, id).query(
        "SELECT nombre, grupo, CONVERT(varchar(10), fecha_inicio, 23) AS inicio FROM materias WHERE id = @id")).recordset[0];
      if (!m) return null;
      const dias = (await rq().input("id", sql.Int, id).query(
        `SELECT dia_semana AS dia, CONVERT(varchar(5), hora_inicio, 108) AS inicio, CONVERT(varchar(5), hora_fin, 108) AS fin
         FROM horarios WHERE materia_id = @id`)).recordset;
      const creadas = [], saltadas = [];
      for (const g of grupos) {
        if (g === m.grupo) continue;
        const r = await rq()
          .input("nombre", sql.NVarChar(100), m.nombre)
          .input("grupo", sql.NVarChar(10), g)
          .input("pid", sql.Int, pid)
          .input("inicio", sql.VarChar(10), m.inicio)
          .query(`INSERT INTO materias (nombre, grupo, profesor_id, fecha_inicio, activa)
                  OUTPUT INSERTED.id
                  SELECT @nombre, @grupo, @pid, CONVERT(date, @inicio, 23), 1
                  WHERE NOT EXISTS (SELECT 1 FROM materias WHERE nombre = @nombre AND grupo = @grupo)`);
        if (!r.recordset.length) { saltadas.push(g); continue; }
        await guardarHorario(rq, r.recordset[0].id, dias);
        creadas.push(g);
      }
      return { creadas, saltadas };
    });
    if (!resultado) return res.status(404).json({ error: "Esa materia ya no existe. Actualiza la lista." });
    res.status(201).json({ ok: true, ...resultado });
  } catch (e) {
    if (e.number === 2627 || e.number === 2601) return res.status(400).json({ error: MSG_MATERIA_ASIS_REPETIDA });
    fallo(res, e);
  }
});

// PUT /api/asistencias/materias/:id · admin → edita la materia y, si llega «dias», su horario
app.put("/api/asistencias/materias/:id", ...asisAdmin, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Materia no válida." });
  const { d, error } = leerMateriaAsis(req.body, false);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    if (d.profesor_id && !(await esProfesor(pool, d.profesor_id))) {
      return res.status(400).json({ error: MSG_NO_ES_PROFESOR });
    }
    const filas = await enTransaccion(pool, async (rq) => {
      // Los pases de lista de una materia son de los alumnos de SU grupo y muestran el grupo actual de la materia:
      // si ya tiene pases, cambiarle el grupo reescribiría ese historial. Para otro grupo se crea otra materia.
      const act = await rq().input("id", sql.Int, id)
        .query(`SELECT m.grupo, (SELECT COUNT(*) FROM lista_sesiones s WHERE s.materia_id = m.id) AS pases
                FROM materias m WITH (UPDLOCK) WHERE m.id = @id`);
      const previa = act.recordset[0];
      if (!previa) return 0;
      if (previa.pases > 0 && String(previa.grupo).trim() !== d.grupo) throw new GrupoConPases(previa.grupo, previa.pases);
      const r = await datosMateriaAsis(rq(), d).input("id", sql.Int, id)
        .query(`UPDATE materias
                   SET nombre = @nombre, grupo = @grupo, profesor_id = @pid,
                       fecha_inicio = CONVERT(date, @inicio, 23), activa = @activa
                 WHERE id = @id`);
      if (!r.rowsAffected[0]) return 0;
      // Si llegan "dias" se reemplaza todo el horario; si no, se deja como está.
      if (d.dias !== null) {
        await rq().input("id", sql.Int, id).query(`DELETE FROM horarios WHERE materia_id = @id`);
        await guardarHorario(rq, id, d.dias);
      }
      return r.rowsAffected[0];
    });
    if (!filas) return res.status(404).json({ error: "No se encontró la materia." });
    res.json({ ok: true });
  } catch (e) {
    if (e instanceof GrupoConPases) {
      return res.status(400).json({
        error: `Esta materia ya tiene ${e.pases} pase(s) de lista del grupo ${e.grupo}, así que no se le puede cambiar el grupo. `
          + "Para el otro grupo registra una materia nueva.",
      });
    }
    if (e.number === 2627 || e.number === 2601) return res.status(400).json({ error: MSG_MATERIA_ASIS_REPETIDA });
    fallo(res, e);
  }
});
// Error que cancela la edición cuando se intenta cambiar el grupo de una materia que ya tiene pases.
class GrupoConPases extends Error {
  constructor(grupo, pases) { super("grupo con pases"); this.grupo = String(grupo).trim(); this.pases = pases; }
}

// Eliminar una materia para siempre (su horario se borra con ella: ON DELETE CASCADE). Los pases de lista que ya tenga
// guardados NO impiden eliminarla: se conservan y siguen mostrando de qué materia eran (ver hayMateriaGuardada). El nombre y
// el grupo de la materia se guardan en cada uno de sus pases y la materia se borra en la misma transacción: o pasa todo o no
// pasa nada. Plan de estudios nuevo = materias nuevas, y el historial de las que se quitan no se pierde.
const MSG_MATERIA_SIN_SCRIPT = "Esta materia ya tiene pases de lista guardados y la base de datos todavía no puede conservarlos si se elimina. "
  + "Ejecuta sql/09-eliminar-materias.sql en SSMS (una sola vez y completo: Ctrl+A y F5) y vuelve a intentarlo. "
  + "Mientras tanto puedes desactivarla para que deje de aparecerle al profesor.";
// Error que cancela el borrado cuando falta sql/09 y la materia ya tiene pases.
class MateriaConPasesSinScript extends Error {}

// DELETE /api/asistencias/materias/:id · admin → { pases } (pases que se conservan)
app.delete("/api/asistencias/materias/:id", ...asisAdmin, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Materia no válida." });
  try {
    const pool = await poolPromise;
    const conCopia = await hayMateriaGuardada(pool);
    const pases = await enTransaccion(pool, async (rq) => {
      const m = await rq().input("id", sql.Int, id).query(`SELECT nombre, grupo FROM materias WHERE id = @id`);
      const materia = m.recordset[0];
      if (!materia) throw new NadaQueEliminar();
      if (!conCopia) {
        // Sin el script los pases no podrían decir de qué materia eran: mientras no se ejecute, esta materia no se elimina.
        const t = await rq().input("id", sql.Int, id).query(`SELECT COUNT(*) AS n FROM lista_sesiones WHERE materia_id = @id`);
        if (t.recordset[0].n > 0) throw new MateriaConPasesSinScript();
      }
      const r = await rq().input("id", sql.Int, id).query(`DELETE FROM materias WHERE id = @id`);
      if (!r.rowsAffected[0]) throw new NadaQueEliminar();            // otra persona la eliminó justo ahora
      if (!conCopia) return 0;
      // La materia ya no existe: sus pases se quedan con su nombre y su grupo (los de este mismo instante).
      const g = await rq()
        .input("id",     sql.Int,          id)
        .input("nombre", sql.NVarChar(100), materia.nombre)
        .input("grupo",  sql.NVarChar(10),  materia.grupo)
        .query(`UPDATE lista_sesiones SET materia_nombre = @nombre, materia_grupo = @grupo WHERE materia_id = @id`);
      return g.rowsAffected[0];
    });
    res.json({ ok: true, pases });
  } catch (e) {
    if (e instanceof NadaQueEliminar) return res.status(404).json({ error: "No se encontró la materia. Actualiza la lista." });
    // 547 = la llave foránea de lista_sesiones.materia_id todavía existe (el script no se ejecutó completo).
    if (e instanceof MateriaConPasesSinScript || e.number === 547) return res.status(400).json({ error: MSG_MATERIA_SIN_SCRIPT });
    fallo(res, e);
  }
});

// Materias que ya se eliminaron pero conservan pases de lista (para el filtro de «Asistencias registradas»).
// Sin el script no puede haber ninguna: no hace falta consultar nada.
// GET /api/asistencias/materias-eliminadas · admin
app.get("/api/asistencias/materias-eliminadas", ...asisAdmin, async (req, res) => {
  try {
    const pool = await poolPromise;
    if (!(await hayMateriaGuardada(pool))) return res.json([]);
    const r = await pool.request()
      .query(`SELECT s.materia_id AS id, MAX(s.materia_nombre) AS nombre, MAX(s.materia_grupo) AS grupo, COUNT(*) AS pases
              FROM lista_sesiones s
              WHERE NOT EXISTS (SELECT 1 FROM materias m WHERE m.id = s.materia_id)
              GROUP BY s.materia_id
              ORDER BY MAX(s.materia_grupo), MAX(s.materia_nombre), s.materia_id`);
    res.json(r.recordset);
  } catch (e) { fallo(res, e); }
});

// Alumnos de la materia = alumnos de su grupo.
// GET /api/asistencias/materias/:id/alumnos → { materia, alumnos }
app.get("/api/asistencias/materias/:id/alumnos", ...asisVer, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Materia no válida." });
  try {
    const pool = await poolPromise;
    const m = await materiaPermitida(pool, req, id);
    if (!m) return res.status(404).json({ error: "No se encontró la materia." });
    const alumnos = await alumnosDelGrupo(pool, m.grupo);
    res.json({ materia: { id: m.id, nombre: m.nombre, grupo: m.grupo, profesor: m.profesor }, alumnos });
  } catch (e) { fallo(res, e); }
});

/* ---------- Días sin clase ---------- */
// GET /api/asistencias/dias-sin-clase · admin
app.get("/api/asistencias/dias-sin-clase", ...asisAdmin, async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input("tope", sql.Int, TOPE_LISTA)
      .query(`SELECT TOP (@tope) id, CONVERT(varchar(10), fecha, 23) AS fecha, motivo, COUNT(*) OVER() AS total_filas
              FROM dias_sin_clase ORDER BY fecha DESC`);
    res.json(listaConTotal(r.recordset));
  } catch (e) { fallo(res, e); }
});

// Una fecha, o un rango (vacaciones) con "hasta". Las fechas ya registradas se respetan.
// Dos formas: un día o un rango (fecha, hasta, motivo), o una lista de días con su propio motivo (dias: [{ fecha, motivo }],
// la usan los días festivos). Las fechas que ya estaban registradas o en las que ya se pasó lista se saltan y la respuesta
// las cuenta (antes un solo pase de lista hacía que se rechazara todo el rango). Si no queda ninguna, se explica por qué.
// Motivo sin espacios de más.
const leerMotivo = (m) => String(m ?? "").trim().replace(/\s+/g, " ");
// POST /api/asistencias/dias-sin-clase · admin → { insertados, ya_estaban, con_pase }
app.post("/api/asistencias/dias-sin-clase", ...asisAdmin, async (req, res) => {
  const lista = [];   // [{ fecha, motivo }]
  if (Array.isArray(req.body?.dias)) {
    if (!req.body.dias.length || req.body.dias.length > MAX_RANGO_DIAS) {
      return res.status(400).json({ error: `Manda de 1 a ${MAX_RANGO_DIAS} días.` });
    }
    for (const x of req.body.dias) {
      const fecha = String(x?.fecha ?? "").trim();
      const motivo = leerMotivo(x?.motivo);
      if (!fechaValida(fecha)) return res.status(400).json({ error: "Hay una fecha que no es válida." });
      if (motivo.length < 3 || motivo.length > 120) return res.status(400).json({ error: "Cada motivo debe tener de 3 a 120 caracteres." });
      if (!lista.some((y) => y.fecha === fecha)) lista.push({ fecha, motivo });
    }
  } else {
    const { fecha, hasta, motivo } = req.body || {};
    const desde = String(fecha || "").trim();
    const fin = String(hasta || "").trim() || desde;
    const mot = leerMotivo(motivo);
    if (!fechaValida(desde) || !fechaValida(fin)) return res.status(400).json({ error: "Escribe una fecha válida." });
    if (fin < desde) return res.status(400).json({ error: "La fecha final no puede ser anterior a la inicial." });
    if (mot.length < 3) return res.status(400).json({ error: "Escribe el motivo (por ejemplo: Día festivo)." });
    if (mot.length > 120) return res.status(400).json({ error: "El motivo puede tener como máximo 120 caracteres." });
    if (diasEntre(desde, fin) >= MAX_RANGO_DIAS) {
      return res.status(400).json({ error: `El rango puede ser de máximo ${MAX_RANGO_DIAS} días.` });
    }
    for (let f = desde; f <= fin; f = sumarDias(f, 1)) lista.push({ fecha: f, motivo: mot });
  }
  const fechas = lista.map((x) => x.fecha).sort();
  try {
    const pool = await poolPromise;
    // No se puede declarar día sin clase una fecha en la que ya se pasó lista: esas fechas se saltan.
    const hay = await pool.request()
      .input("desde", sql.VarChar(10), fechas[0])
      .input("hasta", sql.VarChar(10), fechas[fechas.length - 1])
      .query(`SELECT DISTINCT CONVERT(varchar(10), fecha, 23) AS fecha FROM lista_sesiones
              WHERE fecha BETWEEN CONVERT(date, @desde, 23) AND CONVERT(date, @hasta, 23)`);
    const conPase = new Set(hay.recordset.map((x) => x.fecha));
    const posibles = lista.filter((x) => !conPase.has(x.fecha));
    const saltadas = lista.filter((x) => conPase.has(x.fecha)).map((x) => x.fecha);
    const insertados = await enTransaccion(pool, async (rq) => {
      let n = 0;
      for (const x of posibles) {
        const r = await rq()
          .input("f",      sql.VarChar(10),   x.fecha)
          .input("motivo", sql.NVarChar(120), x.motivo)
          .query(`INSERT INTO dias_sin_clase (fecha, motivo)
                  SELECT CONVERT(date, @f, 23), @motivo
                  WHERE NOT EXISTS (SELECT 1 FROM dias_sin_clase WHERE fecha = CONVERT(date, @f, 23))`);
        n += r.rowsAffected[0];
      }
      return n;
    });
    const yaEstaban = posibles.length - insertados;
    if (!insertados) {
      const error = lista.length === 1
        ? (saltadas.length ? "Ya hay un pase de lista guardado en esa fecha; no se puede marcar como día sin clase."
                           : "Esa fecha ya está registrada como día sin clase.")
        : saltadas.length === lista.length ? "En todas esas fechas ya hay pases de lista guardados; no se pueden marcar como días sin clase."
        : "Todas esas fechas ya estaban registradas como días sin clase" + (saltadas.length ? " o ya tienen pases de lista." : ".");
      return res.status(400).json({ error });
    }
    res.status(201).json({ ok: true, insertados, ya_estaban: yaEstaban, con_pase: saltadas });
  } catch (e) {
    if (e.number === 2627 || e.number === 2601) {
      return res.status(409).json({ error: "Alguien registró esas fechas al mismo tiempo. Actualiza la lista." });
    }
    fallo(res, e);
  }
});

// Quita un día o un rango de días (desde / hasta, inclusive).
// DELETE /api/asistencias/dias-sin-clase?desde=&hasta= · admin → { eliminados }
app.delete("/api/asistencias/dias-sin-clase", ...asisAdmin, async (req, res) => {
  const desde = String(req.query.desde || "").trim();
  const hasta = String(req.query.hasta || "").trim() || desde;
  if (!fechaValida(desde) || !fechaValida(hasta) || hasta < desde) {
    return res.status(400).json({ error: "Fechas no válidas." });
  }
  if (diasEntre(desde, hasta) >= MAX_RANGO_DIAS) {
    return res.status(400).json({ error: `El rango puede ser de máximo ${MAX_RANGO_DIAS} días.` });
  }
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input("desde", sql.VarChar(10), desde)
      .input("hasta", sql.VarChar(10), hasta)
      .query(`DELETE FROM dias_sin_clase
              WHERE fecha BETWEEN CONVERT(date, @desde, 23) AND CONVERT(date, @hasta, 23)`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró ese día sin clase." });
    res.json({ ok: true, eliminados: r.rowsAffected[0] });
  } catch (e) { fallo(res, e); }
});

/* ---------- Calendario y pase de lista del profesor ---------- */
// Cómo se ve cada día del mes para una materia: registrada · pendiente · clase · sin_clase.
// «Agenda del día»: las clases de hoy del profesor (y si ya pasó lista) y los pases que le faltan de los últimos días.
// GET /api/asistencias/hoy · profesor → { hoy, clases, sin_clase, dias, atrasados }
app.get("/api/asistencias/hoy", ...asisProfesor, async (req, res) => {
  try {
    const pool = await poolPromise;
    const p = await pasesAtrasados(pool, DIAS_PASES_ATRASADOS, req.user.id);
    res.json({ hoy: hoyISO(), clases: p.hoyClases, sin_clase: p.sinClaseHoy, dias: p.dias,
               atrasados: p.materias.map((x) => ({ id: x.id, nombre: x.nombre, grupo: x.grupo, fechas: x.fechas.filter((f) => f < hoyISO()) }))
                 .filter((x) => x.fechas.length) });
  } catch (e) { fallo(res, e); }
});

// GET /api/asistencias/calendario?materia_id=&mes=aaaa-mm · profesor → un elemento por día del mes
app.get("/api/asistencias/calendario", ...asisProfesor, async (req, res) => {
  const id = idValido(req.query.materia_id);
  const mes = String(req.query.mes || hoyISO().slice(0, 7));
  if (!id) return res.status(400).json({ error: "Materia no válida." });
  if (!MES_RE.test(mes)) return res.status(400).json({ error: "Mes no válido." });
  try {
    const pool = await poolPromise;
    const m = await materiaPermitida(pool, req, id);
    if (!m) return res.status(404).json({ error: "No se encontró la materia." });
    const desde = mes + "-01";
    const hasta = mes + "-" + String(ultimoDiaDelMes(mes)).padStart(2, "0");
    const ctx = await contextoMateria(pool, m, desde, hasta);
    const dias = [];
    for (let f = desde; f <= hasta; f = sumarDias(f, 1)) {
      const dia = estadoDia(f, ctx);
      const x = { fecha: f, estado: dia.estado, seleccionable: dia.estado === "registrada" || dia.estado === "pendiente" };
      if (dia.motivo) x.motivo = dia.motivo;
      if (dia.horario) x.horario = dia.horario;
      if (dia.estado === "registrada") {
        const s = ctx.sesiones.get(f);
        x.resumen = { total: s.total, presentes: s.presentes, retardos: s.retardos, faltas: s.faltas, justificados: s.justificados };
      }
      dias.push(x);
    }
    const horario = [...ctx.horario].map(([dia, h]) => ({ dia, ...h })).sort((a, b) => a.dia - b.dia);
    res.json({
      hoy: ctx.hoy, mes,
      materia: { id: m.id, nombre: m.nombre, grupo: m.grupo, profesor: m.profesor, fecha_inicio: m.fecha_inicio, horario },
      dias,
    });
  } catch (e) { fallo(res, e); }
});

// La lista de una fecha: los alumnos del grupo (todos "Presente") o lo ya guardado.
// GET /api/asistencias/pase?materia_id=&fecha= · profesor
app.get("/api/asistencias/pase", ...asisProfesor, async (req, res) => {
  const id = idValido(req.query.materia_id);
  const fecha = String(req.query.fecha || "").trim();
  if (!id) return res.status(400).json({ error: "Materia no válida." });
  if (!fechaValida(fecha)) return res.status(400).json({ error: "Fecha no válida." });
  try {
    const pool = await poolPromise;
    const m = await materiaPermitida(pool, req, id);
    if (!m) return res.status(404).json({ error: "No se encontró la materia." });
    const ctx = await contextoMateria(pool, m, fecha, fecha);
    const bloqueo = motivoNoDisponible(fecha, ctx);
    if (bloqueo) return res.status(400).json({ error: bloqueo });
    const sesion = ctx.sesiones.get(fecha) || null;
    const dia = estadoDia(fecha, ctx);
    const alumnos = await alumnosDelPase(pool, m.grupo, sesion && sesion.sesion_id);
    res.json({
      materia: { id: m.id, nombre: m.nombre, grupo: m.grupo },
      fecha, hoy: ctx.hoy,
      horario: dia.horario || null,
      guardado: !!sesion,
      registrado: sesion ? sesion.registrado : null,
      corregido: sesion && sesion.corregido_el ? { el: sesion.corregido_el, por: sesion.corregido_por } : null,
      alumnos,
    });
  } catch (e) { fallo(res, e); }
});

// Guarda el pase de lista de una materia en una fecha. Solo existe un pase por materia y fecha:
// si ya estaba guardado, se corrige ese mismo (nunca se duplica). Todo en una transacción.
// POST /api/asistencias/pase · profesor · { materia_id, fecha, registros: [{ matricula, estado }] }
app.post("/api/asistencias/pase", ...asisProfesor, async (req, res) => {
  const { materia_id, fecha, registros } = req.body || {};
  const id = idValido(materia_id);
  if (!id) return res.status(400).json({ error: "Elige la materia." });
  if (!fechaValida(fecha)) return res.status(400).json({ error: "Elige la fecha." });
  if (!Array.isArray(registros) || !registros.length) {
    return res.status(400).json({ error: "No hay alumnos para guardar." });
  }
  if (registros.length > MAX_REGISTROS) {
    return res.status(400).json({ error: `Máximo ${MAX_REGISTROS} alumnos por pase de lista.` });
  }
  // Matrícula → estado. Si una matrícula llega repetida, vale la última.
  const porAlumno = new Map();
  for (const x of registros) {
    const mat = String((x && x.matricula) ?? "").trim();
    const estado = x && x.estado;
    if (!mat || mat.length > 15 || !ESTADOS_ASISTENCIA.includes(estado)) {
      return res.status(400).json({ error: "Datos no válidos." });
    }
    porAlumno.set(mat, estado);
  }
  const uid = req.user.id;
  try {
    const pool = await poolPromise;
    const m = await materiaPermitida(pool, req, id);
    if (!m) return res.status(404).json({ error: "No se encontró la materia." });
    const ctx = await contextoMateria(pool, m, fecha, fecha);
    const bloqueo = motivoNoDisponible(fecha, ctx);
    if (bloqueo) return res.status(400).json({ error: bloqueo });

    const sesion = ctx.sesiones.get(fecha) || null;
    const conRastro = await hayColumnas(pool, "lista_sesiones", COLS_RASTRO_PASES);
    // Solo se aceptan los alumnos que la pantalla pudo mostrar para este pase.
    const permitidos = new Set(
      (await alumnosDelPase(pool, m.grupo, sesion && sesion.sesion_id)).map(a => a.matricula));
    if ([...porAlumno.keys()].some(mat => !permitidos.has(mat))) {
      return res.status(400).json({ error: "Hay alumnos que no pertenecen a esta materia. Vuelve a cargar la lista." });
    }

    // En una corrección se borran los registros del pase y se insertan de nuevo.
    await enTransaccion(pool, async (rq) => {
      let sid;
      if (sesion) {
        sid = sesion.sesion_id;
        await rq().input("s", sql.Int, sid).query(`DELETE FROM lista_asistencias WHERE sesion_id = @s`);
        // Corrección de un pase ya guardado: queda quién lo corrigió y cuándo (el «Registrado el…» es el del primer guardado).
        if (conRastro) {
          await rq().input("s", sql.Int, sid).input("u", sql.NVarChar(50), String(req.user.usuario || "").slice(0, 50))
            .query(`UPDATE lista_sesiones SET corregido_por = @u, corregido_el = GETDATE() WHERE id = @s`);
        }
      } else {
        const r = await rq()
          .input("m", sql.Int,         id)
          .input("f", sql.VarChar(10), fecha)
          .input("u", sql.Int,         uid)
          .query(`INSERT INTO lista_sesiones (materia_id, fecha, registrado_por)
                  OUTPUT INSERTED.id
                  VALUES (@m, CONVERT(date, @f, 23), @u)`);
        sid = r.recordset[0].id;
      }
      for (const [mat, estado] of porAlumno) {
        await rq()
          .input("s", sql.Int,          sid)
          .input("a", sql.NVarChar(15), mat)
          .input("e", sql.NVarChar(20), estado)
          .query(`INSERT INTO lista_asistencias (sesion_id, matricula, estado) VALUES (@s, @a, @e)`);
      }
    });
    res.json({ ok: true, fecha, total: porAlumno.size, creado: !sesion });
  } catch (e) {
    if (e.number === 2627 || e.number === 2601) {
      return res.status(409).json({ error: "Ya se guardó un pase de lista de esta materia en esa fecha. Vuelve a cargar la fecha para verlo." });
    }
    fallo(res, e);
  }
});

/* ---------- Consulta de asistencias registradas ---------- */
// Filtros opcionales por grupo, materia y fechas (desde / hasta); los usan la consulta y la exportación.
function leerFiltrosRegistradas(q) {
  const grupo = String(q.grupo || "").trim().slice(0, 10) || null;
  const midTxt = String(q.materia_id || "").trim();
  const mid = midTxt ? idValido(midTxt) : null;
  const desde = String(q.desde || "").trim() || null;
  const hasta = String(q.hasta || "").trim() || null;
  if (midTxt && !mid) return { error: "Materia no válida." };
  if ((desde && !fechaValida(desde)) || (hasta && !fechaValida(hasta))) return { error: "Fecha no válida." };
  return { grupo, mid, desde, hasta };
}

// Pases de lista guardados, con filtros opcionales por grupo, materia y fechas (desde / hasta). Incluye los de materias que
// ya se eliminaron (m sin renglón): su nombre y su grupo salen de lo que quedó guardado en el pase. Filtrar por materia usa
// el número que el pase conserva (s.materia_id), así también sirve para una materia eliminada.
// GET /api/asistencias/registradas?grupo=&materia_id=&desde=&hasta= · admin
app.get("/api/asistencias/registradas", ...asisAdmin, async (req, res) => {
  const { grupo, mid, desde, hasta, error } = leerFiltrosRegistradas(req.query);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    const con = await hayNombreRegistro(pool);
    const conMat = await hayMateriaGuardada(pool);
    const mg = materiaGuardadaSql(conMat);
    const r = await pool.request()
      .input("grupo", sql.NVarChar(10), grupo)
      .input("mid",   sql.Int,          mid)
      .input("desde", sql.VarChar(10),  desde)
      .input("hasta", sql.VarChar(10),  hasta)
      .input("tope",  sql.Int,          TOPE_LISTA)
      .query(`SELECT TOP (@tope) s.id, CONVERT(varchar(10), s.fecha, 23) AS fecha, s.materia_id,
                     m.nombre AS materia_viva, ${mg.nombre} AS materia_guardada,
                     m.grupo AS grupo_vivo, ${mg.grupo} AS grupo_guardado,
                     CASE WHEN m.id IS NULL THEN 1 ELSE 0 END AS materia_eliminada,
                     r.usuario AS profesor_cuenta, ${nombreGuardadoSql(con)} AS profesor_guardado,
                     COUNT(a.id) AS total,
                     COUNT(CASE WHEN a.estado = 'Presente'    THEN 1 END) AS presentes,
                     COUNT(CASE WHEN a.estado = 'Retardo'     THEN 1 END) AS retardos,
                     COUNT(CASE WHEN a.estado = 'Falta'       THEN 1 END) AS faltas,
                     COUNT(CASE WHEN a.estado = 'Justificado' THEN 1 END) AS justificados,
                     COUNT(*) OVER() AS total_filas
              FROM lista_sesiones s
              LEFT JOIN materias m ON m.id = s.materia_id
              LEFT JOIN usuarios r ON r.id = s.registrado_por
              LEFT JOIN lista_asistencias a ON a.sesion_id = s.id
              WHERE (@grupo IS NULL OR COALESCE(m.grupo, ${mg.grupo}) = @grupo)
                AND (@mid IS NULL OR s.materia_id = @mid)
                AND (@desde IS NULL OR s.fecha >= CONVERT(date, @desde, 23))
                AND (@hasta IS NULL OR s.fecha <= CONVERT(date, @hasta, 23))
              GROUP BY s.id, s.fecha, s.materia_id, m.id, m.nombre, m.grupo, r.usuario${con ? ", s.registrado_por_nombre" : ""}${groupByMateriaGuardadaSql(conMat)}
              ORDER BY s.fecha DESC, COALESCE(m.nombre, ${mg.nombre}), s.id`);
    const lista = listaConTotal(r.recordset);
    res.json({ ...lista, filas: lista.filas.map(datosDelPase) });
  } catch (e) { fallo(res, e); }
});

// Porcentaje de asistencia por alumno (con los mismos filtros que la consulta): cuenta como asistencia Presente, Retardo y
// Justificado. Lo consultan el admin y Tutorías (para dar seguimiento a los alumnos en riesgo). Van primero los de menor
// porcentaje. También manda la lista de grupos para el filtro (Tutorías no tiene acceso a «Materias y horarios»).
// GET /api/asistencias/porcentajes?grupo=&materia_id=&desde=&hasta= · admin y tutorias
app.get("/api/asistencias/porcentajes", auth, solo("admin", "tutorias"), async (req, res) => {
  const { grupo, mid, desde, hasta, error } = leerFiltrosRegistradas(req.query);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    const mg = materiaGuardadaSql(await hayMateriaGuardada(pool));
    const [r, g] = await Promise.all([
      pool.request()
        .input("grupo", sql.NVarChar(10), grupo)
        .input("mid",   sql.Int,          mid)
        .input("desde", sql.VarChar(10),  desde)
        .input("hasta", sql.VarChar(10),  hasta)
        .input("tope",  sql.Int,          TOPE_LISTA)
        .query(`SELECT TOP (@tope) a.matricula, al.nombre, COALESCE(al.grupo, MAX(COALESCE(m.grupo, ${mg.grupo}))) AS grupo,
                       COUNT(*) AS total,
                       COUNT(CASE WHEN a.estado = 'Presente'    THEN 1 END) AS presentes,
                       COUNT(CASE WHEN a.estado = 'Retardo'     THEN 1 END) AS retardos,
                       COUNT(CASE WHEN a.estado = 'Falta'       THEN 1 END) AS faltas,
                       COUNT(CASE WHEN a.estado = 'Justificado' THEN 1 END) AS justificados,
                       COUNT(*) OVER() AS total_filas
                FROM lista_asistencias a
                JOIN lista_sesiones s ON s.id = a.sesion_id
                LEFT JOIN materias m ON m.id = s.materia_id
                LEFT JOIN alumnos al ON al.matricula = a.matricula
                WHERE (@grupo IS NULL OR COALESCE(m.grupo, ${mg.grupo}) = @grupo)
                  AND (@mid IS NULL OR s.materia_id = @mid)
                  AND (@desde IS NULL OR s.fecha >= CONVERT(date, @desde, 23))
                  AND (@hasta IS NULL OR s.fecha <= CONVERT(date, @hasta, 23))
                GROUP BY a.matricula, al.nombre, al.grupo
                ORDER BY CAST(COUNT(CASE WHEN a.estado <> 'Falta' THEN 1 END) AS float) / COUNT(*), al.nombre`),
      // Los grupos de los pases guardados (también los de materias ya eliminadas, con el grupo que quedó en el pase).
      pool.request().query(`SELECT DISTINCT COALESCE(m.grupo, ${mg.grupo}) AS grupo
                            FROM lista_sesiones s LEFT JOIN materias m ON m.id = s.materia_id
                            WHERE COALESCE(m.grupo, ${mg.grupo}) IS NOT NULL ORDER BY grupo`),
    ]);
    const lista = listaConTotal(r.recordset);
    res.json({ ...lista, grupos: g.recordset.map((x) => x.grupo),
               filas: lista.filas.map((x) => ({ ...x, porcentaje: Math.round(((x.total - x.faltas) / x.total) * 1000) / 10 })) });
  } catch (e) { fallo(res, e); }
});

// Para exportar a PDF / Excel: una fila por alumno y pase de lista, con los mismos filtros que la consulta.
// A diferencia de la consulta (TOPE_LISTA pases), aquí entran todos los que coincidan, hasta MAX_FILAS_EXPORTAR filas.
const MAX_FILAS_EXPORTAR = 20000;
// GET /api/asistencias/exportar · admin
app.get("/api/asistencias/exportar", ...asisAdmin, async (req, res) => {
  const { grupo, mid, desde, hasta, error } = leerFiltrosRegistradas(req.query);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    const con = await hayNombreRegistro(pool);
    const conMat = await hayMateriaGuardada(pool);
    const mg = materiaGuardadaSql(conMat);
    const r = await pool.request()
      .input("grupo", sql.NVarChar(10), grupo)
      .input("mid",   sql.Int,          mid)
      .input("desde", sql.VarChar(10),  desde)
      .input("hasta", sql.VarChar(10),  hasta)
      .query(`SELECT TOP ${MAX_FILAS_EXPORTAR + 1}
                     s.id AS sesion_id, CONVERT(varchar(10), s.fecha, 23) AS fecha,
                     m.nombre AS materia_viva, ${mg.nombre} AS materia_guardada,
                     m.grupo AS grupo_vivo, ${mg.grupo} AS grupo_guardado,
                     CASE WHEN m.id IS NULL THEN 1 ELSE 0 END AS materia_eliminada,
                     r.usuario AS profesor_cuenta, ${nombreGuardadoSql(con)} AS profesor_guardado,
                     x.matricula, COALESCE(a.nombre, x.matricula) AS nombre, x.estado
              FROM lista_sesiones s
              LEFT JOIN materias m ON m.id = s.materia_id
              LEFT JOIN usuarios r ON r.id = s.registrado_por
              JOIN lista_asistencias x ON x.sesion_id = s.id
              LEFT JOIN alumnos a ON a.matricula = x.matricula
              WHERE (@grupo IS NULL OR COALESCE(m.grupo, ${mg.grupo}) = @grupo)
                AND (@mid IS NULL OR s.materia_id = @mid)
                AND (@desde IS NULL OR s.fecha >= CONVERT(date, @desde, 23))
                AND (@hasta IS NULL OR s.fecha <= CONVERT(date, @hasta, 23))
              ORDER BY s.fecha DESC, COALESCE(m.nombre, ${mg.nombre}), COALESCE(m.grupo, ${mg.grupo}), s.id, a.nombre`);
    if (r.recordset.length > MAX_FILAS_EXPORTAR) {
      return res.status(400).json({
        error: `Hay más de ${MAX_FILAS_EXPORTAR} registros para exportar. Acota con los filtros de grupo, materia o fechas.`,
      });
    }
    res.json(r.recordset.map(datosDelPase));
  } catch (e) { fallo(res, e); }
});

// Detalle de un pase de lista: cada alumno con su estado (el profesor solo ve los de sus materias).
// GET /api/asistencias/sesiones/:id → { sesion, alumnos }
app.get("/api/asistencias/sesiones/:id", ...asisVer, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Pase de lista no válido." });
  try {
    const pool = await poolPromise;
    const con = await hayNombreRegistro(pool);
    const conMat = await hayMateriaGuardada(pool);
    const mg = materiaGuardadaSql(conMat);
    const conRastro = await hayColumnas(pool, "lista_sesiones", COLS_RASTRO_PASES);
    // El administrador ve también los pases de materias eliminadas (m sin renglón); el profesor solo los de sus materias.
    const s = await pool.request()
      .input("id",  sql.Int, id)
      .input("uid", sql.Int, profesorDe(req.user))
      .query(`SELECT s.id, CONVERT(varchar(10), s.fecha, 23) AS fecha,
                     CONVERT(varchar(16), s.fecha_registro, 120) AS registrado, s.materia_id,
                     ${conRastro ? "CONVERT(varchar(16), s.corregido_el, 120)" : "NULL"} AS corregido_el,
                     ${conRastro ? "s.corregido_por" : "NULL"} AS corregido_por,
                     m.nombre AS materia_viva, ${mg.nombre} AS materia_guardada,
                     m.grupo AS grupo_vivo, ${mg.grupo} AS grupo_guardado,
                     CASE WHEN m.id IS NULL THEN 1 ELSE 0 END AS materia_eliminada,
                     r.usuario AS profesor_cuenta, ${nombreGuardadoSql(con)} AS profesor_guardado
              FROM lista_sesiones s
              LEFT JOIN materias m ON m.id = s.materia_id
              LEFT JOIN usuarios r ON r.id = s.registrado_por
              WHERE s.id = @id AND (@uid IS NULL OR m.profesor_id = @uid)`);
    if (!s.recordset[0]) return res.status(404).json({ error: "No se encontró el pase de lista." });
    const a = await pool.request().input("id", sql.Int, id)
      .query(`SELECT x.matricula, a.nombre, x.estado
              FROM lista_asistencias x
              JOIN alumnos a ON a.matricula = x.matricula
              WHERE x.sesion_id = @id
              ORDER BY a.nombre`);
    res.json({ sesion: datosDelPase(s.recordset[0]), alumnos: a.recordset });
  } catch (e) { fallo(res, e); }
});

/* ---------- Actividades por área ---------- */
// Las áreas que registran actividades. Vinculación, Desarrollo del Estudiante y Mantenimiento ya no: llevan sus listas
// propias (LISTAS_AREA, más abajo). Sus actividades anteriores se quedan en actividades_area, pero la app ya no las usa.
const AREAS_CON_ACTIVIDADES = [
  "servicios_escolares", "formacion_tecnica", "cajas", "tutorias", "deporte_cultura", "informatica",
  "promocion",   // además de sus visitas y carteles (promocion_actividades), registra actividades como las demás áreas
];
// Permisos de actividades: ver (las áreas y admin) y escribir (solo las áreas). Cada área solo ve lo suyo.
const deAreaVer = [auth, solo(...AREAS_CON_ACTIVIDADES, "admin")];
const deAreaEscribir = [auth, solo(...AREAS_CON_ACTIVIDADES)];

// Resumen de las áreas para el admin: cuántas actividades lleva cada una, cuántas este mes, la última y el avance
// promedio. Las áreas sin actividades salen con 0, para ver de un vistazo quién no ha registrado nada.
// GET /api/actividades/resumen · admin → { areas, promocion }
app.get("/api/actividades/resumen", auth, solo("admin"), async (req, res) => {
  try {
    const pool = await poolPromise;
    const mes = hoyISO().slice(0, 8) + "01";
    const r = await pool.request().input("mes", sql.VarChar(10), mes).query(`
      SELECT area, COUNT(*) AS total,
             SUM(CASE WHEN dia >= CONVERT(date, @mes, 23) THEN 1 ELSE 0 END) AS mes,
             CONVERT(varchar(10), MAX(dia), 23) AS ultima, AVG(CAST(porcentaje AS float)) AS avance
      FROM actividades_area WHERE area IS NOT NULL GROUP BY area`);
    const por = new Map(r.recordset.map((x) => [x.area, x]));
    const areas = AREAS_CON_ACTIVIDADES.map((a) => {
      const x = por.get(a);
      return { area: a, total: x ? x.total : 0, mes: x ? x.mes : 0, ultima: x ? x.ultima : null,
               avance: x && x.avance !== null ? Math.round(x.avance) : null };
    });
    // Las visitas, carteles y demás de Promoción van en su propia tabla.
    let promocion = null;
    if (await hayTabla(pool, "promocion_actividades")) {
      const p = (await pool.request().input("mes", sql.VarChar(10), mes).query(`
        SELECT COUNT(*) AS total, SUM(CASE WHEN fecha >= CONVERT(date, @mes, 23) THEN 1 ELSE 0 END) AS mes,
               CONVERT(varchar(10), MAX(fecha), 23) AS ultima
        FROM promocion_actividades`)).recordset[0];
      promocion = { total: p.total, mes: p.mes || 0, ultima: p.ultima };
    }
    res.json({ areas, promocion });
  } catch (e) { fallo(res, e); }
});

// GET /api/actividades?area= → actividades del área (el admin elige cuál con ?area=)
app.get("/api/actividades", ...deAreaVer, async (req, res) => {
  const area = req.user.rol === "admin"
    ? String(req.query.area || "")
    : req.user.rol;
  if (!AREAS_CON_ACTIVIDADES.includes(area)) {
    return res.status(400).json({ error: "Área no válida." });
  }
  try {
    const pool = await poolPromise;
    const r = await pool
      .request()
      .input("area", sql.NVarChar(30), area)
      .input("tope", sql.Int, TOPE_LISTA)
      .query(`SELECT TOP (@tope) id, CONVERT(varchar(10), dia, 23) AS dia, actividad,
                     responsable, porcentaje, observaciones, COUNT(*) OVER() AS total_filas
              FROM actividades_area
              WHERE area = @area
              ORDER BY dia DESC, id DESC`);
    res.json(listaConTotal(r.recordset));
  } catch (e) {
    fallo(res, e);
  }
});

// Devuelve { d } o { error } con un mensaje que dice qué corregir. Los largos son los del formulario (las columnas son más
// grandes): un texto más largo da un mensaje claro en lugar de guardarse recortado.
function leerActividad(b) {
  const { dia, actividad, responsable, porcentaje, observaciones } = b || {};
  const pct = porcentaje === null || porcentaje === undefined || porcentaje === "" ? NaN : Number(porcentaje);
  if (!fechaValida(String(dia ?? ""))) return { error: "Escribe una fecha válida." };
  const act = textoCampo(actividad, 200, "la actividad", true);
  if (act.error) return { error: act.error };
  const resp = textoCampo(responsable, 80, "el responsable", false);
  if (resp.error) return { error: resp.error };
  if (!Number.isInteger(pct) || pct < 0 || pct > 100) return { error: "Elige el status (del 0 al 100%)." };
  let obs = null;
  if (pct < 100) {
    const o = textoCampo(observaciones, 300, "las observaciones", false);
    if (o.error) return { error: o.error };
    if (!o.v) return { error: "Si el status es menor a 100%, explica el motivo en observaciones." };
    obs = o.v;
  }
  return { d: { dia: String(dia), actividad: act.v, responsable: resp.v, porcentaje: pct, observaciones: obs } };
}

// Parámetros de una actividad. El área sale de la sesión, nunca de lo que manda el navegador.
function datosActividad(request, area, d) {
  return request
    .input("area", sql.NVarChar(30), area)
    .input("dia", sql.NVarChar(10), d.dia)
    .input("actividad", sql.NVarChar(200), d.actividad)
    .input("responsable", sql.NVarChar(80), d.responsable)
    .input("porcentaje", sql.Int, d.porcentaje)
    .input("observaciones", sql.NVarChar(300), d.observaciones);
}

// POST /api/actividades · área → registra una actividad
app.post("/api/actividades", ...deAreaEscribir, async (req, res) => {
  const { d, error } = leerActividad(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    await datosActividad(pool.request(), req.user.rol, d).query(
      `INSERT INTO actividades_area (area, dia, actividad, responsable, porcentaje, observaciones)
       VALUES (@area, CONVERT(date, @dia, 23), @actividad, @responsable, @porcentaje, @observaciones)`
    );
    res.status(201).json({ ok: true });
  } catch (e) {
    if ([241, 242, 8114].includes(e.number)) return res.status(400).json({ error: "La fecha no es válida." });
    fallo(res, e);
  }
});

// PUT /api/actividades/:id · área → edita una actividad propia
app.put("/api/actividades/:id", ...deAreaEscribir, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Actividad no válida." });
  const { d, error } = leerActividad(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const pool = await poolPromise;
    const r = await datosActividad(pool.request(), req.user.rol, d)
      .input("id", sql.Int, id)
      .query(`UPDATE actividades_area
              SET dia = CONVERT(date, @dia, 23), actividad = @actividad, responsable = @responsable,
                  porcentaje = @porcentaje, observaciones = @observaciones
              WHERE id = @id AND area = @area`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró la actividad." });
    res.json({ ok: true });
  } catch (e) {
    if ([241, 242, 8114].includes(e.number)) return res.status(400).json({ error: "La fecha no es válida." });
    fallo(res, e);
  }
});

// Cada área solo elimina sus propias actividades.
// DELETE /api/actividades/:id · área
app.delete("/api/actividades/:id", ...deAreaEscribir, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: "Actividad no válida." });
  try {
    const pool = await poolPromise;
    const r = await pool
      .request()
      .input("id", sql.Int, id)
      .input("area", sql.NVarChar(30), req.user.rol)
      .query(`DELETE FROM actividades_area WHERE id = @id AND area = @area`);
    if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró la actividad. Puede que ya se haya eliminado." });
    res.json({ ok: true });
  } catch (e) {
    fallo(res, e);
  }
});

/* ---------- Vinculación, Desarrollo del Estudiante y Mantenimiento (sql/17-seguimiento-areas.sql) ---------- */
// En lugar de actividades, estas tres áreas llevan listas propias. Cada área registra, edita y elimina lo suyo; el admin
// solo consulta. Las cinco listas funcionan igual, así que comparten las rutas (rutasDeLista): cada una describe su tabla,
// sus columnas, cómo se validan y cómo se filtran. Nombres de tabla y de columna son textos fijos del código.
// «clave» es la de MODULOS en index.html, y «avisos» cuenta lo que pide atención (portada del área y panel del admin).
const MSG_FALTA_SEGUIMIENTO =
  "Faltan las tablas de Vinculación, Desarrollo del Estudiante y Mantenimiento. Ejecuta sql/17-seguimiento-areas.sql en SSMS.";
const MSG_SIN_ALUMNO =
  "No hay un alumno con esa matrícula. Búscalo por su nombre; si no aparece, pide al administrador que lo registre en Alumnos.";

const TIPOS_PRACTICA = ["Prácticas profesionales", "Servicio social"];
const ESTADOS_PRACTICA = ["Por iniciar", "En curso", "Concluido", "Cancelado"];
const MAX_HORAS = 2000;
const ESTADOS_BECA = ["En trámite", "Activa", "Suspendida", "Rechazada", "Cancelada"];
const TIPOS_SEGUIMIENTO = ["Seguro facultativo (IMSS)", "Orientación educativa"];
const PRIORIDADES = ["Alta", "Media", "Baja"];
const ESTADOS_FALLA = ["Pendiente", "En proceso", "Resuelta", "Cancelada"];
const CATEGORIAS_PREVENTIVO = ["Aula", "Taller", "Baño", "Aire acondicionado", "Otro"];
const ESTADOS_PREVENTIVO = ["Programado", "Realizado", "Cancelado"];
// Cada cuánto se puede repetir un mantenimiento preventivo al programarlo (días o meses entre una fecha y la siguiente).
const REPETICIONES = {
  semana: { dias: 7 }, quincena: { dias: 14 }, mes: { meses: 1 }, bimestre: { meses: 2 },
  trimestre: { meses: 3 }, semestre: { meses: 6 }, anual: { meses: 12 },
};
const MAX_VECES = 24;

// El mismo día, n meses después; si ese mes no tiene ese día (31 de enero + 1 mes), queda en el último día del mes.
function sumarMeses(iso, n) {
  const [y, m, d] = iso.split("-").map(Number);
  const ultimo = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, ultimo))).toISOString().slice(0, 10);
}

// Lee los campos de un formulario y se queda con el primer error, que dice qué campo corregir.
// Métodos: texto(), opcion(), fecha(), entero() y matricula() devuelven el valor limpio o null;
// falla() anota un error propio y resultado(d) entrega { d } o { error }.
function lector(b) {
  const datos = b || {};
  let error = null;
  const falla = (m) => { error = error || m; return null; };
  const vacio = (v) => v === undefined || v === null || v === "";
  const texto = (campo, max, nombre, obligatorio) => {
    const t = textoCampo(datos[campo], max, nombre, obligatorio);
    return t.error ? falla(t.error) : t.v;
  };
  return {
    falla,
    texto,
    opcion(campo, lista, mensaje, porDefecto) {
      const v = vacio(datos[campo]) ? porDefecto : datos[campo];
      return lista.includes(v) ? v : falla(mensaje);
    },
    fecha(campo, nombre, obligatoria) {
      if (vacio(datos[campo])) return obligatoria ? falla(`Escribe ${nombre}.`) : null;
      const v = String(datos[campo]);
      return fechaValida(v) ? v : falla(`Revisa ${nombre}: no es una fecha válida.`);
    },
    entero(campo, min, max, nombre) {
      const n = vacio(datos[campo]) ? NaN : Number(datos[campo]);
      return Number.isInteger(n) && n >= min && n <= max ? n : falla(`Escribe ${nombre} (un número entero de ${min} a ${max}).`);
    },
    matricula() {
      const m = String(datos.matricula ?? "").trim();
      return /^\d{4,15}$/.test(m) ? m : falla("Elige al alumno: escribe su matrícula (solo números).");
    },
    resultado(d) { return error ? { error } : { d }; },
  };
}

// Prácticas profesionales y servicio social (Vinculación).
function leerPractica(b) {
  const f = lector(b);
  const d = {
    matricula: f.matricula(),
    tipo: f.opcion("tipo", TIPOS_PRACTICA, "Elige el tipo: prácticas profesionales o servicio social."),
    empresa: f.texto("empresa", 150, "la empresa o dependencia", true),
    horas_requeridas: f.entero("horas_requeridas", 1, MAX_HORAS, "las horas requeridas"),
    horas_cumplidas: f.entero("horas_cumplidas", 0, MAX_HORAS, "las horas cumplidas"),
    fecha_inicio: f.fecha("fecha_inicio", "la fecha de inicio", true),
    fecha_fin: f.fecha("fecha_fin", "la fecha de término", false),
    estado: f.opcion("estado", ESTADOS_PRACTICA, "Elige el estado.", "En curso"),
    observaciones: f.texto("observaciones", 300, "las observaciones", false),
  };
  if (d.fecha_inicio && d.fecha_fin && d.fecha_fin < d.fecha_inicio) f.falla("La fecha de término no puede ser anterior a la de inicio.");
  if (d.estado === "Concluido" && d.horas_cumplidas !== null && d.horas_requeridas !== null && d.horas_cumplidas < d.horas_requeridas) {
    f.falla("Para marcarlo como «Concluido», las horas cumplidas deben llegar a las requeridas.");
  }
  return f.resultado(d);
}

// Becas (Desarrollo del Estudiante).
function leerBeca(b) {
  const f = lector(b);
  const d = {
    matricula: f.matricula(),
    tipo: f.texto("tipo", 80, "el tipo de beca", true),
    vigencia_desde: f.fecha("vigencia_desde", "el inicio de la vigencia", true),
    vigencia_hasta: f.fecha("vigencia_hasta", "el fin de la vigencia", true),
    estado: f.opcion("estado", ESTADOS_BECA, "Elige el estado de la beca.", "En trámite"),
    observaciones: f.texto("observaciones", 300, "las observaciones", false),
  };
  if (d.vigencia_desde && d.vigencia_hasta && d.vigencia_hasta < d.vigencia_desde) f.falla("La vigencia no puede terminar antes de empezar.");
  return f.resultado(d);
}

// Notas de seguimiento: seguro del IMSS u orientación educativa (Desarrollo del Estudiante).
function leerSeguimiento(b) {
  const f = lector(b);
  return f.resultado({
    matricula: f.matricula(),
    tipo: f.opcion("tipo", TIPOS_SEGUIMIENTO, "Elige el tipo: seguro facultativo (IMSS) u orientación educativa."),
    fecha: f.fecha("fecha", "la fecha", true),
    nota: f.texto("nota", 500, "la nota", true),
  });
}

// Reportes de fallas (Mantenimiento).
function leerFalla(b) {
  const f = lector(b);
  const hoy = hoyISO();
  const d = {
    fecha: f.fecha("fecha", "la fecha del reporte", true),
    lugar: f.texto("lugar", 80, "el lugar", true),
    descripcion: f.texto("descripcion", 300, "la falla", true),
    reporta: f.texto("reporta", 80, "quién reporta", false),
    prioridad: f.opcion("prioridad", PRIORIDADES, "Elige la prioridad: Alta, Media o Baja.", "Media"),
    estado: f.opcion("estado", ESTADOS_FALLA, "Elige el estado de la falla.", "Pendiente"),
    responsable: f.texto("responsable", 80, "el responsable", false),
    fecha_resuelta: null,
    solucion: f.texto("solucion", 300, "la solución", false),
  };
  if (d.fecha && d.fecha > hoy) f.falla("La fecha del reporte no puede ser futura.");
  // La fecha en que se resolvió solo se guarda en las resueltas; si no se escribe, es hoy.
  if (d.estado === "Resuelta") {
    d.fecha_resuelta = f.fecha("fecha_resuelta", "la fecha en que se resolvió", false) || hoy;
    if (d.fecha_resuelta > hoy) f.falla("La fecha en que se resolvió no puede ser futura.");
    if (d.fecha && d.fecha_resuelta < d.fecha) f.falla("La falla no pudo resolverse antes de reportarse.");
  }
  return f.resultado(d);
}

// Mantenimiento preventivo (Mantenimiento).
function leerPreventivo(b) {
  const f = lector(b);
  const hoy = hoyISO();
  const d = {
    categoria: f.opcion("categoria", CATEGORIAS_PREVENTIVO, "Elige a qué se le da mantenimiento."),
    lugar: f.texto("lugar", 80, "el lugar", true),
    tarea: f.texto("tarea", 150, "la tarea", true),
    fecha: f.fecha("fecha", "la fecha programada", true),
    estado: f.opcion("estado", ESTADOS_PREVENTIVO, "Elige el estado.", "Programado"),
    responsable: f.texto("responsable", 80, "el responsable", false),
    fecha_realizado: null,
    observaciones: f.texto("observaciones", 300, "las observaciones", false),
  };
  if (d.estado === "Realizado") {
    d.fecha_realizado = f.fecha("fecha_realizado", "la fecha en que se hizo", false) || hoy;
    if (d.fecha_realizado > hoy) f.falla("La fecha en que se hizo no puede ser futura.");
  }
  return f.resultado(d);
}

// Al programar se puede repetir la tarea cada cierto tiempo: devuelve { filas } (una por fecha) o { error }.
function repetirPreventivo(body, d) {
  const cada = String(body?.repetir ?? "");
  if (!cada) return { filas: [d] };
  const paso = Object.prototype.hasOwnProperty.call(REPETICIONES, cada) ? REPETICIONES[cada] : null;
  const veces = Number(body?.veces);
  if (!paso) return { error: "Elige cada cuánto se repite." };
  if (!Number.isInteger(veces) || veces < 2 || veces > MAX_VECES) return { error: `Escribe cuántas veces se programa (de 2 a ${MAX_VECES}).` };
  if (d.estado !== "Programado") return { error: "Solo las tareas «Programado» se pueden repetir." };
  // Cada fecha se calcula desde la primera, para que un fin de mes no se vaya recorriendo.
  const filas = Array.from({ length: veces }, (_, i) =>
    ({ ...d, fecha: paso.dias ? sumarDias(d.fecha, paso.dias * i) : sumarMeses(d.fecha, paso.meses * i) }));
  if (!filas.every((x) => fechaValida(x.fecha))) return { error: "Las repeticiones llegan a fechas no válidas. Revisa la fecha." };
  return { filas };
}

// Lo que pide atención en cada lista. Las mismas condiciones sirven de filtro en la lista (grupos) y de cifra en los avisos
// (avisos), así lo que dice el aviso es justo lo que se ve al abrir la lista con ese filtro. Son fragmentos fijos de SQL:
// las fechas llegan como parámetros (fechasDeAvisos).
const DIAS_POR_VENCER = 30;
const fechasDeAvisos = (hoy) => [
  ["hoy", sql.VarChar(10), hoy],
  ["limite", sql.VarChar(10), sumarDias(hoy, DIAS_POR_VENCER)],   // fin de la ventana de «por vencer»
  ["mes", sql.VarChar(10), hoy.slice(0, 8) + "01"],               // primer día del mes en curso
];
// Sigue abierto pero ya no debería: completó sus horas, ya pasó su fecha de término o debió empezar y sigue «Por iniciar».
const SQL_PRACTICA_POR_ACTUALIZAR = `t.estado IN (N'Por iniciar', N'En curso') AND (t.horas_cumplidas >= t.horas_requeridas
  OR t.fecha_fin < CONVERT(date, @hoy, 23) OR (t.estado = N'Por iniciar' AND t.fecha_inicio < CONVERT(date, @hoy, 23)))`;
// Ya renovada: el alumno tiene otra beca del mismo tipo que empieza después (en trámite o activa).
const SQL_BECA_RENOVADA = `EXISTS (SELECT 1 FROM dbo.de_becas n WHERE n.matricula = t.matricula AND n.tipo = t.tipo
  AND n.vigencia_desde > t.vigencia_desde AND n.estado IN (N'En trámite', N'Activa'))`;
const SQL_BECA_POR_VENCER = `t.estado = N'Activa' AND t.vigencia_hasta >= CONVERT(date, @hoy, 23)
  AND t.vigencia_hasta <= CONVERT(date, @limite, 23) AND NOT ${SQL_BECA_RENOVADA}`;
const SQL_FALLA_ABIERTA = "t.estado IN (N'Pendiente', N'En proceso')";
const SQL_PREVENTIVO_ATRASADO = "t.estado = N'Programado' AND t.fecha < CONVERT(date, @hoy, 23)";

const FECHA = "fecha";   // columnas DATE: viajan como texto aaaa-mm-dd
// Una entrada por lista. Propiedades:
//   clave     nombre de la lista (el mismo que en MODULOS de index.html)
//   ruta      dirección de la API            area      rol que escribe
//   tabla     tabla de la base               leer      función que valida el formulario
//   columnas  columna → tipo de SQL          conAlumno la lista es de un alumno (por matrícula)
//   extra     columna calculada adicional    filtros   parámetro de la URL → valores permitidos
//   grupos    valores de filtro que equivalen a una condición («vencidas», «abiertas»...)
//   avisos    cifra → condición que se cuenta
//   buscar    columnas donde busca ?q=       orden     ORDER BY
//   repetido  mensaje si el registro ya existe
//   porMes    se consulta mes por mes        repartir  crea varias filas de un solo formulario
const LISTAS_AREA = [
  {
    clave: "practicas", ruta: "/api/vinculacion/practicas", area: "vinculacion", tabla: "vinc_practicas", leer: leerPractica, conAlumno: true,
    columnas: {
      matricula: sql.NVarChar(15), tipo: sql.NVarChar(30), empresa: sql.NVarChar(150), horas_requeridas: sql.Int,
      horas_cumplidas: sql.Int, fecha_inicio: FECHA, fecha_fin: FECHA, estado: sql.NVarChar(12), observaciones: sql.NVarChar(300),
    },
    filtros: { tipo: TIPOS_PRACTICA, estado: ESTADOS_PRACTICA },
    grupos: { estado: { por_actualizar: SQL_PRACTICA_POR_ACTUALIZAR } },
    avisos: { por_actualizar: SQL_PRACTICA_POR_ACTUALIZAR, en_curso: "t.estado = N'En curso'" },
    buscar: ["a.nombre", "t.matricula", "t.empresa"],
    orden: "t.fecha_inicio DESC, t.id DESC",
    repetido: "Ese alumno ya tiene un registro por iniciar o en curso de ese tipo. Edita ese registro o márcalo como «Cancelado».",
  },
  {
    clave: "becas", ruta: "/api/desarrollo/becas", area: "desarrollo_estudiante", tabla: "de_becas", leer: leerBeca, conAlumno: true,
    columnas: {
      matricula: sql.NVarChar(15), tipo: sql.NVarChar(80), vigencia_desde: FECHA, vigencia_hasta: FECHA,
      estado: sql.NVarChar(12), observaciones: sql.NVarChar(300),
    },
    extra: `CASE WHEN ${SQL_BECA_RENOVADA} THEN 1 ELSE 0 END AS renovada`,
    filtros: { estado: ESTADOS_BECA },
    // «Vencida» no se guarda: es una beca activa cuya vigencia ya terminó.
    grupos: {
      estado: {
        vigentes: "t.estado = N'Activa' AND t.vigencia_hasta >= CONVERT(date, @hoy, 23)",
        por_vencer: SQL_BECA_POR_VENCER,
        vencidas: "t.estado = N'Activa' AND t.vigencia_hasta < CONVERT(date, @hoy, 23)",
      },
    },
    avisos: { por_vencer: SQL_BECA_POR_VENCER, en_tramite: "t.estado = N'En trámite'" },
    buscar: ["a.nombre", "t.matricula", "t.tipo"],
    orden: "t.vigencia_desde DESC, t.id DESC",
    repetido: "Ese alumno ya tiene registrada esa beca con la misma fecha de inicio.",
  },
  {
    clave: "seguimiento", ruta: "/api/desarrollo/seguimiento", area: "desarrollo_estudiante", tabla: "de_seguimiento", leer: leerSeguimiento, conAlumno: true,
    columnas: { matricula: sql.NVarChar(15), tipo: sql.NVarChar(30), fecha: FECHA, nota: sql.NVarChar(500) },
    filtros: { tipo: TIPOS_SEGUIMIENTO },
    avisos: { mes: "t.fecha >= CONVERT(date, @mes, 23) AND t.fecha <= CONVERT(date, @hoy, 23)" },
    buscar: ["a.nombre", "t.matricula", "t.nota"],
    orden: "t.fecha DESC, t.id DESC",
  },
  {
    clave: "fallas", ruta: "/api/mantenimiento/fallas", area: "mantenimiento", tabla: "mant_fallas", leer: leerFalla,
    columnas: {
      fecha: FECHA, lugar: sql.NVarChar(80), descripcion: sql.NVarChar(300), reporta: sql.NVarChar(80), prioridad: sql.NVarChar(6),
      estado: sql.NVarChar(12), responsable: sql.NVarChar(80), fecha_resuelta: FECHA, solucion: sql.NVarChar(300),
    },
    filtros: { estado: ESTADOS_FALLA, prioridad: PRIORIDADES },
    grupos: { estado: { abiertas: SQL_FALLA_ABIERTA } },
    avisos: { abiertas: SQL_FALLA_ABIERTA, alta: `${SQL_FALLA_ABIERTA} AND t.prioridad = N'Alta'` },
    buscar: ["t.lugar", "t.descripcion"],
    orden: "t.fecha DESC, t.id DESC",
  },
  {
    clave: "preventivo", ruta: "/api/mantenimiento/preventivo", area: "mantenimiento", tabla: "mant_preventivo", leer: leerPreventivo,
    columnas: {
      categoria: sql.NVarChar(20), lugar: sql.NVarChar(80), tarea: sql.NVarChar(150), fecha: FECHA, estado: sql.NVarChar(12),
      responsable: sql.NVarChar(80), fecha_realizado: FECHA, observaciones: sql.NVarChar(300),
    },
    filtros: { categoria: CATEGORIAS_PREVENTIVO },
    avisos: { atrasadas: SQL_PREVENTIVO_ATRASADO, hoy: "t.estado = N'Programado' AND t.fecha = CONVERT(date, @hoy, 23)" },
    buscar: [],
    orden: "t.fecha DESC, t.id DESC",
    porMes: true,            // ?mes=aaaa-mm: las tareas de ese mes (el calendario), y aparte las atrasadas
    repartir: repetirPreventivo,
  },
];
const AREAS_CON_LISTAS = [...new Set(LISTAS_AREA.map((L) => L.area))];

// Cuenta los avisos de las listas que se le pasan: { clave: { area, aviso: n, ... } }. Una lista cuya tabla falta
// (sql/17 sin ejecutar) no aparece. Cada cifra es un COUNT(*) aparte porque SQL Server no deja contar una condición
// que lleva una subconsulta (la de las becas renovadas) dentro de un COUNT(CASE ...).
async function contarAvisos(pool, listas) {
  const hoy = hoyISO();
  const resultado = {};
  await Promise.all(listas.filter((L) => L.avisos).map(async (L) => {
    if (!(await hayTabla(pool, L.tabla))) return;
    const rq = pool.request();
    for (const p of fechasDeAvisos(hoy)) rq.input(...p);
    const cuentas = Object.entries(L.avisos).map(([nombre, condicion]) => `(SELECT COUNT(*) FROM dbo.${L.tabla} t WHERE ${condicion}) AS ${nombre}`);
    const r = await rq.query(`SELECT ${cuentas.join(", ")}`);
    resultado[L.clave] = { area: L.area, ...r.recordset[0] };
  }));
  return resultado;
}

// Portada de cada área: cada tarjeta dice lo que está pendiente. El área ve lo suyo; el admin, lo de las tres.
// GET /api/areas/avisos → { hoy, avisos }
app.get("/api/areas/avisos", auth, solo(...AREAS_CON_LISTAS, "admin"), async (req, res) => {
  try {
    const pool = await poolPromise;
    const listas = LISTAS_AREA.filter((L) => req.user.rol === "admin" || L.area === req.user.rol);
    res.json({ hoy: hoyISO(), avisos: await contarAvisos(pool, listas) });
  } catch (e) {
    fallo(res, e);
  }
});

// Crea las cuatro rutas de una lista a partir de su definición en LISTAS_AREA:
// GET (filtrar y buscar), POST (registrar), PUT /:id (editar) y DELETE /:id (eliminar).
function rutasDeLista(L) {
  const ver = [auth, solo(L.area, "admin")];
  const escribir = [auth, solo(L.area)];
  // Fragmentos de SQL que se arman una sola vez con los nombres fijos de la definición.
  const nombres = Object.keys(L.columnas);
  const columnasSql = nombres.map((c) => (L.columnas[c] === FECHA ? `CONVERT(varchar(10), t.${c}, 23) AS ${c}` : `t.${c}`)).join(", ");
  const desde = `FROM dbo.${L.tabla} t ${L.conAlumno ? "LEFT JOIN alumnos a ON a.matricula = t.matricula" : ""}`;
  const seleccion = `t.id, ${columnasSql}, t.registrado_por${L.extra ? ", " + L.extra : ""}` +
    `${L.conAlumno ? ", a.nombre AS alumno, a.grupo" : ""}, COUNT(*) OVER() AS total_filas`;
  const valor = (c) => (L.columnas[c] === FECHA ? `CONVERT(date, @${c}, 23)` : `@${c}`);
  const conDatos = (rq, d) => {
    for (const c of nombres) rq.input(c, L.columnas[c] === FECHA ? sql.VarChar(10) : L.columnas[c], d[c]);
    return rq;
  };
  const sinAlumno = async (pool, d) => {
    if (!L.conAlumno) return false;
    const r = await pool.request().input("m", sql.NVarChar(15), d.matricula).query("SELECT 1 AS hay FROM alumnos WHERE matricula = @m");
    return !r.recordset.length;
  };
  // Errores de la base que tienen un mensaje propio. Devuelve true si ya contestó.
  const errorDeDatos = (res, e) => {
    if ((e.number === 2627 || e.number === 2601) && L.repetido) { res.status(409).json({ error: L.repetido }); return true; }
    if (e.number === 547 && String(e.message).includes("_alumno")) { res.status(400).json({ error: MSG_SIN_ALUMNO }); return true; }
    return false;
  };

  // Lista: arma el WHERE según los filtros que lleguen; los valores van siempre como parámetros.
  app.get(L.ruta, ...ver, async (req, res) => {
    const hoy = hoyISO();
    const donde = ["1 = 1"];
    const parametros = fechasDeAvisos(hoy);
    for (const [nombre, validos] of Object.entries(L.filtros)) {
      const v = String(req.query[nombre] || "");
      if (!v) continue;
      const grupo = L.grupos?.[nombre];
      if (grupo && Object.prototype.hasOwnProperty.call(grupo, v)) donde.push(grupo[v]);
      else if (validos.includes(v)) {
        donde.push(`t.${nombre} = @f_${nombre}`);
        parametros.push(["f_" + nombre, L.columnas[nombre], v]);
      } else return res.status(400).json({ error: "Filtro no válido." });
    }
    const q = String(req.query.q || "").trim().slice(0, 120);
    if (q && L.buscar.length) {
      donde.push("(" + L.buscar.map((c) => `CHARINDEX(@q, ${c} ${SIN_ACENTOS}) > 0`).join(" OR ") + ")");
      parametros.push(["q", sql.NVarChar(120), q]);
    }
    const filtrosSinMes = [...donde];
    if (L.porMes) {
      const mes = String(req.query.mes || hoy.slice(0, 7));
      if (!MES_RE.test(mes)) return res.status(400).json({ error: "Mes no válido." });
      donde.push("t.fecha >= CONVERT(date, @desde, 23) AND t.fecha < CONVERT(date, @hasta, 23)");
      parametros.push(["desde", sql.VarChar(10), mes + "-01"], ["hasta", sql.VarChar(10), sumarMeses(mes + "-01", 1)]);
    }
    try {
      const pool = await poolPromise;
      if (!(await hayTabla(pool, L.tabla))) return res.status(503).json({ error: MSG_FALTA_SEGUIMIENTO });
      const pedir = (condiciones, orden) => {
        const rq = pool.request().input("tope", sql.Int, TOPE_LISTA);
        for (const p of parametros) rq.input(...p);
        return rq.query(`SELECT TOP (@tope) ${seleccion} ${desde} WHERE ${condiciones.join(" AND ")} ORDER BY ${orden}`);
      };
      const respuesta = { ...listaConTotal((await pedir(donde, L.orden)).recordset), hoy };
      if (L.porMes) {
        // Lo que ya debió hacerse y sigue «Programado», de cualquier mes.
        const atrasadas = [...filtrosSinMes, SQL_PREVENTIVO_ATRASADO];
        respuesta.atrasadas = listaConTotal((await pedir(atrasadas, L.orden)).recordset);
      }
      res.json(respuesta);
    } catch (e) {
      fallo(res, e);
    }
  });

  // Alta (el preventivo puede crear varias fechas a la vez, en una sola transacción).
  app.post(L.ruta, ...escribir, async (req, res) => {
    const { d, error } = L.leer(req.body);
    if (error) return res.status(400).json({ error });
    const reparto = L.repartir ? L.repartir(req.body, d) : { filas: [d] };
    if (reparto.error) return res.status(400).json({ error: reparto.error });
    try {
      const pool = await poolPromise;
      if (!(await hayTabla(pool, L.tabla))) return res.status(503).json({ error: MSG_FALTA_SEGUIMIENTO });
      if (await sinAlumno(pool, d)) return res.status(400).json({ error: MSG_SIN_ALUMNO });
      await enTransaccion(pool, async (rq) => {
        for (const fila of reparto.filas) {
          await conDatos(rq(), fila)
            .input("usuario", sql.NVarChar(50), String(req.user.usuario || "").slice(0, 50))
            .query(`INSERT INTO dbo.${L.tabla} (${nombres.join(", ")}, registrado_por)
                    VALUES (${nombres.map(valor).join(", ")}, @usuario)`);
        }
      });
      res.status(201).json({ ok: true, creadas: reparto.filas.length });
    } catch (e) {
      if (!errorDeDatos(res, e)) fallo(res, e);
    }
  });

  // Edición de un registro.
  app.put(L.ruta + "/:id", ...escribir, async (req, res) => {
    const id = idValido(req.params.id);
    if (!id) return res.status(400).json({ error: "Registro no válido." });
    const { d, error } = L.leer(req.body);
    if (error) return res.status(400).json({ error });
    try {
      const pool = await poolPromise;
      if (!(await hayTabla(pool, L.tabla))) return res.status(503).json({ error: MSG_FALTA_SEGUIMIENTO });
      if (await sinAlumno(pool, d)) return res.status(400).json({ error: MSG_SIN_ALUMNO });
      const r = await conDatos(pool.request(), d).input("id", sql.Int, id)
        .query(`UPDATE dbo.${L.tabla} SET ${nombres.map((c) => `${c} = ${valor(c)}`).join(", ")} WHERE id = @id`);
      if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró el registro. Puede que otra persona lo haya eliminado." });
      res.json({ ok: true });
    } catch (e) {
      if (!errorDeDatos(res, e)) fallo(res, e);
    }
  });

  // Eliminación de un registro.
  app.delete(L.ruta + "/:id", ...escribir, async (req, res) => {
    const id = idValido(req.params.id);
    if (!id) return res.status(400).json({ error: "Registro no válido." });
    try {
      const pool = await poolPromise;
      if (!(await hayTabla(pool, L.tabla))) return res.status(503).json({ error: MSG_FALTA_SEGUIMIENTO });
      const r = await pool.request().input("id", sql.Int, id).query(`DELETE FROM dbo.${L.tabla} WHERE id = @id`);
      if (!r.rowsAffected[0]) return res.status(404).json({ error: "No se encontró el registro. Puede que ya se haya eliminado." });
      res.json({ ok: true });
    } catch (e) {
      fallo(res, e);
    }
  });
}
LISTAS_AREA.forEach(rutasDeLista);

/* ---------- Cuerpos que no se pueden leer ---------- */
// Un JSON mal formado, o un cuerpo que pasa el límite (100 kb; 2 MB en la importación de alumnos), llegan hasta aquí.
// Se contestan en JSON, como todo lo demás, en lugar de la página de error de Express (que muestra rutas internas).
app.use((err, req, res, next) => {
  if (err && err.type === "entity.too.large") {
    const importando = String(req.originalUrl || "").startsWith("/api/alumnos/importar");
    return res.status(413).json({
      error: importando ? "El archivo trae demasiados datos para importarlo de una sola vez. Divídelo en partes."
                        : "Los datos enviados son demasiado grandes.",
    });
  }
  if (err && err.type === "entity.parse.failed") return res.status(400).json({ error: "Los datos enviados no son válidos." });
  next(err);
});

/* ---------- Arranque ---------- */
// Prepara en la base lo que necesita el servidor: la columna usuarios.activo y la tabla respaldos_log. Se puede repetir
// sin problema. La cuenta con la que se conecta el servidor normalmente solo lee y escribe datos (db_datareader y
// db_datawriter), no puede cambiar tablas: si el cambio automático no se puede hacer, se avisa y se sigue con lo que ya
// exista. El mismo cambio está en sql/11-usuarios-respaldos.sql, para correrlo una vez en SSMS como sa.
const MSG_FALTA_SCRIPT_USUARIOS = "Ejecuta sql/11-usuarios-respaldos.sql en SSMS (como sa, completo: Ctrl+A y F5).";
async function prepararBase(pool) {
  try {
    await pool.request().query(`
      IF COL_LENGTH('usuarios', 'activo') IS NULL
        ALTER TABLE usuarios ADD activo BIT NOT NULL CONSTRAINT DF_usuarios_activo DEFAULT 1;
      IF OBJECT_ID('respaldos_log', 'U') IS NULL
        CREATE TABLE respaldos_log (
          id INT IDENTITY(1,1) PRIMARY KEY,
          fecha DATETIME NOT NULL DEFAULT GETDATE(),
          ok BIT NOT NULL,
          archivo NVARCHAR(500) NULL,
          error NVARCHAR(1000) NULL,
          origen NVARCHAR(20) NOT NULL
        );`);
  } catch (e) {
    console.warn("AVISO: no se pudo preparar la base de datos automáticamente (" + e.message + ").");
  }
  const r = await pool.request().query("SELECT COL_LENGTH('dbo.usuarios', 'activo') AS activo");
  // Sin usuarios.activo no se puede validar ninguna sesión: no tiene sentido encender el servidor.
  if (!r.recordset[0].activo) {
    console.error("ERROR: a la tabla usuarios le falta la columna activo. " + MSG_FALTA_SCRIPT_USUARIOS);
    process.exit(1);
  }
  for (const a of await revisarSistema(pool)) console.warn("AVISO: " + a);
}

// Lo que le falta a la instalación: scripts de sql/ sin ejecutar y librerías sin instalar. La consola lo escribe al
// arrancar y el panel del admin lo muestra en «Estado del sistema». Devuelve los avisos (textos); [] = todo en orden.
async function revisarSistema(pool) {
  const avisos = [];
  const r = await pool.request().query(`
    SELECT OBJECT_ID('dbo.respaldos_log', 'U') AS respaldos,
           OBJECT_ID('dbo.bitacora_pagos', 'U') AS bitacora,
           OBJECT_ID('dbo.CK_pagos_alumnos_estado') AS cancelado,
           (SELECT TOP 1 [definition] FROM sys.check_constraints
            WHERE name = 'CK_usuarios_rol' AND parent_object_id = OBJECT_ID('dbo.usuarios')) AS roles_ck`);
  const f = r.recordset[0];
  // Roles que «Usuarios» ofrece pero que la restricción de la tabla todavía no acepta (si no hay restricción, no hay nada que avisar).
  if (f.roles_ck) {
    const sinRol = ROLES.filter((rol) => !String(f.roles_ck).includes(`'${rol}'`));
    if (sinRol.length) avisos.push("La base de datos todavía no acepta estos roles: " + sinRol.join(", ") + ". " + MSG_FALTA_SCRIPT_USUARIOS);
  }
  if (!f.respaldos) avisos.push(MSG_FALTA_RESPALDOS);
  // Sin la tabla de la bitácora no se pueden guardar pagos.
  if (!f.bitacora) avisos.push(MSG_FALTA_BITACORA);
  if (!(await hayColumnas(pool, "curso_registros", COLS_RASTRO_CURSOS)) || !(await hayColumnas(pool, "lista_sesiones", COLS_RASTRO_PASES))) {
    avisos.push(MSG_FALTA_RASTRO);
  }
  if (!(await hayEstatus(pool))) avisos.push(MSG_FALTA_ESTATUS);
  if (!(await hayTabla(pool, "curso_sesiones")) || !(await hayTabla(pool, "curso_certificados"))) {
    avisos.push("Faltan la agenda de Ofimática y los certificados. Ejecuta sql/14-ofimatica-certificados.sql en SSMS.");
  }
  if (!f.cancelado || !(await hayTabla(pool, "conceptos_pago")) || !(await hayCambiarContrasena(pool))) {
    avisos.push("Faltan los pagos cancelados, el catálogo de conceptos y las contraseñas temporales. Ejecuta sql/16-pagos-cuentas.sql en SSMS.");
  }
  for (const L of LISTAS_AREA) {
    if (!(await hayTabla(pool, L.tabla))) { avisos.push(MSG_FALTA_SEGUIMIENTO); break; }
  }
  const faltan = Object.values(LIBRERIAS).filter((x) => !fs.existsSync(path.join(__dirname, "node_modules", x)));
  if (faltan.length) {
    avisos.push("Faltan librerías de la página (" + faltan.map((x) => x.split("/").slice(0, x.startsWith("@") ? 2 : 1).join("/")).join(", ") + "). " +
      "Ejecuta npm install en la carpeta de la app; mientras tanto no se puede importar alumnos y las exportaciones salen en CSV o impresión.");
  }
  // Los índices no cambian lo que hace la app, solo su velocidad con muchos registros: basta con un recordatorio.
  try {
    const ix = await pool.request().query(
      "SELECT COUNT(*) AS n FROM sys.indexes WHERE name IN ('IX_pagos_alumnos_matricula', 'IX_alumnos_grupo', 'IX_lista_sesiones_fecha')");
    if (ix.recordset[0].n < 3) {
      avisos.push("Faltan los índices de sql/15-indices.sql. La app funciona igual, pero con muchos registros las listas " +
        "tardan más. Ejecútalo en SSMS cuando nadie la esté usando.");
    }
  } catch { /* solo es un recordatorio */ }
  if (BACKUP_MINUTO === null) avisos.push("El respaldo automático está desactivado: BACKUP_HORA del archivo .env no es una hora válida (HH:MM).");
  return avisos;
}

// Direcciones IPv4 de este equipo, para escribir en la consola cómo entrar desde otras computadoras.
function direccionesRed(puerto) {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => `http://${i.address}:${puerto}`);
}

// Arranque: primero la conexión, luego se prepara la base y hasta entonces se aceptan peticiones.
const PORT = process.env.PORT || 3000;
poolPromise
  .then(async (pool) => {
    await prepararBase(pool);
    // "0.0.0.0" permite que otras computadoras de la red entren con la IP de este equipo.
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`En esta computadora: http://localhost:${PORT}`);
      direccionesRed(PORT).forEach((d) => console.log(`Desde otras computadoras: ${d}`));
      programarRespaldos();
    }).on("error", (e) => {
      if (e.code === "EADDRINUSE") {
        console.error(`No se pudo iniciar: el puerto ${PORT} ya está en uso. Lo más probable es que la app ya esté corriendo ` +
          `(en otra ventana o como servicio; revísalo con npm run servicio:estado) y se pueda abrir en http://localhost:${PORT}. ` +
          "Si es otro programa, cambia PORT en el archivo .env.");
      } else {
        console.error("No se pudo iniciar el servidor:", e.message);
      }
      process.exit(1);
    });
  })
  .catch((e) => {
    console.error("No se pudo iniciar:", e.message, "| código:", e.code, "| detalle:", e.originalError && e.originalError.message);
    process.exit(1);
  });