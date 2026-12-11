// Crea una cuenta desde la consola (por ejemplo, el primer administrador, antes de poder entrar a «Usuarios»).
// Uso: node crear-usuario.js usuario contraseña rol
// Aplica las mismas reglas de usuario, contraseña y rol que la pantalla «Usuarios» (reglas-cuentas.js).
const bcrypt = require("bcryptjs");
const { sql, poolPromise } = require("./db");
const { ROLES, USUARIO_RE, MSG_USUARIO, errorContrasena } = require("./reglas-cuentas");

// Función que se ejecuta de inmediato, para poder usar await.
(async () => {
  // 1) Leer lo que se escribió en la consola (los dos primeros elementos son «node» y el archivo).
  // Con «-» como contraseña se toma de la variable de entorno CONTRASENA_NUEVA (así la pasa instalar.ps1).
  const [, , usuario, escrita, rol] = process.argv;
  const contrasena = escrita === "-" ? process.env.CONTRASENA_NUEVA : escrita;
  if (!usuario || !contrasena || !rol) {
    console.log("Uso: node crear-usuario.js usuario contraseña rol");
    console.log("Roles disponibles: " + ROLES.join(", "));
    process.exit(1);
  }
  // 2) Validar usuario, contraseña y rol.
  const problema = !USUARIO_RE.test(usuario) ? MSG_USUARIO
    : errorContrasena(contrasena) || (!ROLES.includes(rol) ? "Rol no válido. Roles disponibles: " + ROLES.join(", ") : "");
  if (problema) {
    console.log(problema);
    process.exit(1);
  }
  // 3) Guardar la cuenta. La contraseña nunca se guarda tal cual, solo cifrada con bcrypt.
  const hash = await bcrypt.hash(contrasena, 10);
  const pool = await poolPromise;
  await pool
    .request()
    .input("u", sql.NVarChar(50), usuario)
    .input("h", sql.NVarChar(200), hash)
    .input("r", sql.NVarChar(30), rol)
    .query("INSERT INTO usuarios (usuario, contrasena_hash, rol, activo) VALUES (@u, @h, @r, 1)");
  console.log(`Usuario "${usuario}" creado con rol "${rol}".`);
  process.exit(0);
// Errores de SQL Server traducidos a un mensaje que dice qué hacer.
})().catch((e) => {
  console.error(
    e.number === 2627 || e.number === 2601 ? "Ese usuario ya existe."
      : e.number === 547 ? "La base de datos todavía no acepta ese rol. Ejecuta sql/11-usuarios-respaldos.sql en SSMS."
        : e.number === 207 ? "Falta la columna usuarios.activo. Ejecuta sql/11-usuarios-respaldos.sql en SSMS."
          : "Error: " + e.message
  );
  process.exit(1);
});
