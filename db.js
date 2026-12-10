// =============================================================================
// Conexión con SQL Server. Exporta { sql, poolPromise }:
//   sql          la librería mssql (para indicar los tipos de los parámetros: sql.Int, sql.NVarChar...)
//   poolPromise  promesa del grupo de conexiones: const pool = await poolPromise;
// La conexión se abre una sola vez, al cargar este archivo, y la comparten todas las peticiones.
// =============================================================================
// El .env se lee de la carpeta de la app y no de la carpeta desde donde se arranca (un servicio de Windows arranca en otra).
require("dotenv").config({ path: require("path").join(__dirname, ".env") });
const sql = require("mssql");

const servidor = process.env.DB_SERVER || "localhost";
// Azure SQL (servidor *.database.windows.net) exige la conexión cifrada y tiene un certificado válido. Con el SQL Server
// del plantel la conexión sigue sin cifrar, como siempre.
const esAzure = /\.database\.windows\.net$/i.test(servidor);

// Datos de conexión, tomados del .env (ver «Configuración» en CLAUDE.md).
const config = {
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  server: servidor,
  database: process.env.DB_NAME || "ConalepPagos",
  options: { trustServerCertificate: !esAzure, encrypt: esAzure },
  connectionTimeout: esAzure ? 30000 : 15000,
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
// Una base de Azure SQL que se pausó por falta de uso rechaza los primeros intentos mientras despierta (error 40613). Llega
// con el mismo código que una contraseña incorrecta (ELOGIN), así que se reconoce por el mensaje.
const baseDespertando = (e) => esAzure && e.code === "ELOGIN" && /is not currently available/i.test(e.message);

// Abre la conexión, reintentando mientras el error sea de red o la base esté despertando.
// Devuelve el grupo de conexiones; si no se puede, lanza el último error.
async function conectar() {
  for (let intento = 1; ; intento++) {
    try {
      const pool = await new sql.ConnectionPool(config).connect();
      console.log("Conectado a SQL Server");
      return pool;
    } catch (e) {
      if (!(ERRORES_DE_RED.includes(e.code) || baseDespertando(e)) || intento > REINTENTOS) throw e;
      console.warn(`SQL Server todavía no responde (${e.message}). Intento ${intento} de ${REINTENTOS}: ` +
        `se vuelve a probar en ${ESPERA_MS / 1000} segundos (Ctrl+C para cancelar).`);
      await new Promise((r) => setTimeout(r, ESPERA_MS));
    }
  }
}

const poolPromise = conectar();

module.exports = { sql, poolPromise };