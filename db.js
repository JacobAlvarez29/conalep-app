// El .env se lee de la carpeta de la app y no de la carpeta desde donde se arranca (un servicio de Windows arranca en otra).
require("dotenv").config({ path: require("path").join(__dirname, ".env") });
const sql = require("mssql");

const config = {
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  server: process.env.DB_SERVER || "localhost",
  database: process.env.DB_NAME || "ConalepPagos",
  options: { trustServerCertificate: true, encrypt: false },
};

if (process.env.DB_INSTANCE) {
  // Instancia con nombre (ej. SQLEXPRESS): no usar puerto
  config.options.instanceName = process.env.DB_INSTANCE;
} else {
  config.port = Number(process.env.DB_PORT) || 1433;
}

// Al encender la computadora, la app (si corre como servicio) puede arrancar antes que SQL Server. Si la conexión falla
// porque el servidor todavía no responde, se vuelve a intentar cada 10 segundos durante 2 minutos. Un usuario o una
// contraseña incorrectos (u otro error) fallan de inmediato.
const REINTENTOS = 12;
const ESPERA_MS = 10 * 1000;
const ERRORES_DE_RED = ["ESOCKET", "ETIMEOUT", "EINSTLOOKUP", "ECONNCLOSED"];

async function conectar() {
  for (let intento = 1; ; intento++) {
    try {
      const pool = await new sql.ConnectionPool(config).connect();
      console.log("Conectado a SQL Server");
      return pool;
    } catch (e) {
      if (!ERRORES_DE_RED.includes(e.code) || intento > REINTENTOS) throw e;
      console.warn(`SQL Server todavía no responde (${e.message}). Intento ${intento} de ${REINTENTOS}: ` +
        `se vuelve a probar en ${ESPERA_MS / 1000} segundos (Ctrl+C para cancelar).`);
      await new Promise((r) => setTimeout(r, ESPERA_MS));
    }
  }
}

const poolPromise = conectar();

module.exports = { sql, poolPromise };