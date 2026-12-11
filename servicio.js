// Instala la app como servicio de Windows, para que arranque sola al encender la computadora (aunque nadie inicie sesión)
// y se vuelva a levantar si se cae. Usa node-windows, que registra server.js con winsw. También abre el puerto de la app
// en el Firewall de Windows para las computadoras de la red local (y lo cierra al quitar el servicio).
//
// Uso, en la carpeta de la app y en una terminal abierta como administrador (Windows pide confirmar):
//   npm run servicio:instalar    instala el servicio y lo arranca
//   npm run servicio:reiniciar   después de actualizar la app (server.js, index.html, .env)
//   npm run servicio:quitar      la app deja de arrancar sola; se vuelve a usar npm start
//   npm run servicio:estado      dice si está instalado y si está corriendo (no necesita administrador)
//
// Con el servicio, lo que el servidor escribe en la consola (avisos de scripts que faltan, respaldos, errores) queda en la
// carpeta daemon\ de la app: conalepapp.out.log, conalepapp.err.log y conalepapp.wrapper.log.
// Si se actualiza Node.js o se mueve la carpeta de la app, hay que quitar el servicio y volver a instalarlo.
const path = require("path");
const fs = require("fs");
const net = require("net");
const { execFileSync } = require("child_process");
require("dotenv").config({ path: path.join(__dirname, ".env") });

// Nombre visible en «Servicios» de Windows, puerto de la app y orden escrita en la consola.
const NOMBRE = "Conalep App";
const ID_WINDOWS = "conalepapp.exe";   // nombre interno que le da node-windows (el NOMBRE sin espacios, en minúsculas)
const PORT = Number(process.env.PORT) || 3000;
const accion = process.argv[2];

// Describe el servicio para node-windows. Se carga aquí dentro para que «estado» no dependa de la librería.
function crearServicio() {
  const { Service } = require("node-windows");
  return new Service({
    name: NOMBRE,
    description: "App del plantel CONALEP: pagos, alumnos, actividades, asistencias y respaldos.",
    script: path.join(__dirname, "server.js"),
    workingDirectory: __dirname,
    // Si el servidor se cae, se vuelve a levantar a los 2 segundos. Si se cae 5 veces en un minuto (por ejemplo, falta
    // JWT_SECRET en .env), el servicio se detiene: el motivo queda en daemon\conalepapp.err.log.
    wait: 2,
    grow: 0.5,
    maxRestarts: 5,
  });
}

// Estado según Windows (sc query funciona sin ser administrador).
function estadoWindows() {
  try {
    const salida = execFileSync("sc.exe", ["query", ID_WINDOWS], { encoding: "utf8" });
    if (/RUNNING/.test(salida)) return "corriendo";
    if (/STOPPED/.test(salida)) return "detenido";
    if (/PENDING/.test(salida)) return "arrancando o deteniéndose";
    return "instalado";
  } catch {
    return null;   // sc termina con error cuando el servicio no existe
  }
}

// El puerto ocupado casi siempre es una copia de la app abierta con npm start: el servicio no podría arrancar.
function puertoLibre(puerto) {
  return new Promise((resolve) => {
    const prueba = net.createServer()
      .once("error", () => resolve(false))
      .once("listening", () => prueba.close(() => resolve(true)))
      .listen(puerto, "0.0.0.0");
  });
}

// Regla del Firewall de Windows para que las computadoras de la misma red (y solo de esa red) entren al puerto de la app,
// esté Windows tratando la red como «pública» o como «privada».
const REGLA = "Conalep App";
function netsh(...datos) {
  execFileSync("netsh.exe", ["advfirewall", "firewall", ...datos], { stdio: "ignore" });
}

// netsh termina con error si la regla no existe (o si no hay permisos de administrador).
function cerrarFirewall() {
  try { netsh("delete", "rule", `name=${REGLA}`); } catch { /* no había nada que quitar */ }
}

// Se borra antes de agregar porque netsh no reemplaza: quedarían reglas repetidas o con el puerto anterior.
function abrirFirewall() {
  cerrarFirewall();
  try {
    netsh("add", "rule", `name=${REGLA}`, "dir=in", "action=allow", "protocol=TCP", `localport=${PORT}`,
      "remoteip=localsubnet", "profile=any");
    console.log(`Firewall: las computadoras de la red pueden entrar por el puerto ${PORT}.`);
  } catch {
    console.log(`AVISO: no se pudo abrir el puerto ${PORT} en el Firewall de Windows; puede que otras computadoras no ` +
      "puedan entrar. Usa una terminal abierta como administrador y ejecuta npm run servicio:reiniciar.");
  }
}

// Muestra un mensaje y termina el programa (codigo 0 = todo bien, 1 = error).
function terminar(mensaje, codigo = 0) {
  console.log(mensaje);
  process.exit(codigo);
}

// Comprueba que se pueda arrancar (.env, JWT_SECRET, puerto libre) y entonces instala e inicia el servicio.
// node-windows avisa cada resultado con un evento («install», «start», «error»...).
async function instalar() {
  if (!fs.existsSync(path.join(__dirname, ".env"))) {
    terminar("Falta el archivo .env en la carpeta de la app. Créalo (ver CLAUDE.md) antes de instalar el servicio.", 1);
  }
  if (!process.env.JWT_SECRET) terminar("Falta JWT_SECRET en el archivo .env: sin él el servidor no arranca.", 1);
  if (estadoWindows()) {
    terminar("El servicio ya está instalado. Para reinstalarlo (por ejemplo, tras actualizar Node.js), primero ejecuta " +
      "npm run servicio:quitar.", 1);
  }
  if (!(await puertoLibre(PORT))) {
    terminar(`El puerto ${PORT} está ocupado: probablemente la app está abierta con npm start. Ciérrala (Ctrl+C en su ` +
      "ventana) y vuelve a intentarlo.", 1);
  }
  const svc = crearServicio();
  svc.on("install", () => {
    console.log("Servicio instalado. Arrancándolo...");
    svc.start();
  });
  svc.on("start", () => terminar(`Listo: la app corre como servicio «${NOMBRE}» y arrancará sola al encender la ` +
    `computadora. Ábrela en http://localhost:${PORT}. Sus mensajes quedan en la carpeta daemon\\.`));
  svc.on("alreadyinstalled", () => terminar("El servicio ya estaba instalado.", 1));
  svc.on("invalidinstallation", () => terminar("Hay una instalación incompleta del servicio. Ejecuta npm run " +
    "servicio:quitar y vuelve a instalarlo.", 1));
  svc.on("error", (e) => terminar("No se pudo instalar el servicio: " + (e && e.message ? e.message : e), 1));
  abrirFirewall();
  svc.install();
}

// Detiene y elimina el servicio.
function quitar() {
  if (!estadoWindows()) terminar("El servicio no está instalado.");
  const svc = crearServicio();
  svc.on("uninstall", () => terminar("Servicio quitado. La app ya no arranca sola: para abrirla usa npm start."));
  svc.on("alreadyuninstalled", () => terminar("El servicio no estaba instalado."));
  svc.on("error", (e) => terminar("No se pudo quitar el servicio: " + (e && e.message ? e.message : e), 1));
  cerrarFirewall();
  svc.uninstall();
}

// Vuelve a arrancar el servicio para que tome los cambios del código o del .env.
function reiniciar() {
  if (!estadoWindows()) terminar("El servicio no está instalado. Instálalo con npm run servicio:instalar.", 1);
  const svc = crearServicio();
  svc.on("start", () => terminar(`Servicio reiniciado. La app ya usa los cambios: http://localhost:${PORT}`));
  svc.on("error", (e) => terminar("No se pudo reiniciar el servicio: " + (e && e.message ? e.message : e), 1));
  abrirFirewall();   // por si cambió PORT en el .env
  svc.restart();
}

// Informa si está instalado y corriendo.
function estado() {
  const e = estadoWindows();
  if (!e) terminar("El servicio no está instalado: la app solo corre mientras esté abierta con npm start.");
  terminar(`El servicio «${NOMBRE}» está ${e}.` + (e === "corriendo" ? ` Ábrela en http://localhost:${PORT}` :
    " Revisa daemon\\conalepapp.err.log para ver por qué, y luego npm run servicio:reiniciar."));
}

// Se ejecuta la función cuyo nombre coincide con lo que se escribió en la consola.
const acciones = { instalar, quitar, reiniciar, estado };
if (!acciones[accion]) {
  terminar("Uso: node servicio.js instalar | reiniciar | quitar | estado  (instalar, reiniciar y quitar, como administrador)", 1);
}
acciones[accion]();
