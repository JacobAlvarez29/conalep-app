// Reglas de las cuentas de usuario, compartidas por server.js y crear-usuario.js para que las dos formas de crear una
// cuenta acepten exactamente lo mismo.

// Los roles que existen: los que ofrece «Usuarios» al crear una cuenta o cambiarle el rol. La restricción
// CK_usuarios_rol de la base tiene que aceptarlos todos (sql/01-crear-base.sql y sql/11-usuarios-respaldos.sql).
// Cada rol es un área del plantel: «admin» administra todo y «profesor» pasa lista; los demás usan la
// pantalla de su área.
const ROLES = [
  "admin", "promocion", "informatica",
  "mantenimiento", "servicios_escolares", "desarrollo_estudiante", "vinculacion",
  "formacion_tecnica", "cajas", "tutorias", "deporte_cultura", "profesor",
];

// Nombre de usuario: de 3 a 50 caracteres (usuarios.usuario es NVARCHAR(50)), sin espacios ni acentos.
const USUARIO_RE = /^[A-Za-z0-9._-]{3,50}$/;
const MSG_USUARIO = "El usuario debe tener de 3 a 50 caracteres: letras, números, punto, guion o guion bajo.";

const CONTRASENA_MIN = 8;
const CONTRASENA_MAX_BYTES = 72;      // bcrypt solo usa los primeros 72 bytes de la contraseña

// Reglas de la contraseña de cualquier cuenta (al crearla y al cambiarla). Devuelve el aviso, o "" si está bien.
function errorContrasena(contrasena) {
  if (contrasena.length < CONTRASENA_MIN) return `La contraseña debe tener al menos ${CONTRASENA_MIN} caracteres.`;
  if (contrasena !== contrasena.trim()) return "La contraseña no puede empezar ni terminar con espacios.";
  if (Buffer.byteLength(contrasena, "utf8") > CONTRASENA_MAX_BYTES) return "La contraseña es demasiado larga. Acórtala un poco.";
  return "";
}

module.exports = { ROLES, USUARIO_RE, MSG_USUARIO, errorContrasena };
