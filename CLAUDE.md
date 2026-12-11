# CONALEP – App del plantel

Aplicación web para la red local del plantel: pagos de alumnos y gastos del plantel, alumnos, usuarios y roles,
actividades de cada área (Promoción, Informática y demás), prácticas y servicio social, becas, seguimiento, fallas y
mantenimiento preventivo, asistencias de profesores y respaldos de la base de datos.
Node.js + Express + SQL Server (`mssql`). No hay build ni frontend con framework.

## Comandos

- Run the server with `npm start` or `npm run dev`; these are the scripts defined for this project.
  - `npm run dev` usa `node --watch` y reinicia al guardar `server.js`.
- Servicio de Windows (`servicio.js`, con `node-windows`), para que la app arranque sola con la computadora y se
  levante si se cae: `npm run servicio:instalar`, `servicio:reiniciar` (tras actualizar el código o el `.env`) y
  `servicio:quitar`, en una terminal como administrador; `npm run servicio:estado` no lo necesita. Con el servicio, la
  salida de la consola queda en `daemon/` (no se sube a git). Si se actualiza Node.js o se mueve la carpeta, reinstalar.
  `instalar` y `reiniciar` crean la regla «Conalep App» del Firewall de Windows (puerto `PORT`, solo la red local);
  `quitar` la borra.
- Crear una cuenta (la primera, antes de poder entrar a «Usuarios»):
  `node crear-usuario.js <usuario> <contraseña> <rol>`. Aplica las mismas reglas que la pantalla «Usuarios».
- No hay pruebas automáticas ni linter. Para comprobar un cambio hay que levantar el servidor y probarlo en el navegador
  (http://localhost:PORT).

## Instalar en la computadora del plantel

Solo la computadora que hace de servidor lleva instalación; los trabajadores entran con el navegador.

1. Copiar la carpeta de la app a un lugar fijo (p. ej. `C:\conalep-app`), sin `.env` ni `daemon/`.
2. Doble clic en `instalar.cmd` y aceptar el permiso de administrador (necesita internet la primera vez).
   `instalar.ps1` instala Node.js y SQL Server Express si faltan (con `winget`), activa el modo mixto y TCP, crea la
   base, la cuenta `app_conalep`, el `.env` y el primer admin, instala el servicio y quita la suspensión automática.
   La base empieza vacía. Se puede volver a correr: conserva la base y las cuentas.
3. Copiar `Conalep.url` (lo genera el instalador) al escritorio de cada trabajador, conectado a la misma red.

Un script SQL nuevo con número de dos cifras en `sql/` lo toma el instalador sin cambiarlo.

## Configuración (`.env`, no se sube a git)

Se lee de la carpeta de la app (`path.join(__dirname, ".env")`), no de la carpeta desde la que se arranca.

- Conexión: `DB_USER`, `DB_PASSWORD`, `DB_SERVER`, `DB_NAME` (por defecto `ConalepPagos`) y `DB_INSTANCE` (instancia con
  nombre, p. ej. SQLEXPRESS) **o** `DB_PORT` (si no hay instancia; por defecto 1433).
- `JWT_SECRET`: obligatorio, el servidor no arranca sin él. `PORT`: por defecto 3000.
- Respaldos (opcionales): `BACKUP_DIR` (carpeta del equipo de SQL Server), `BACKUP_HORA` (HH:MM, por defecto 02:00) y
  `BACKUP_CONSERVAR` (copias que se conservan, por defecto 14). El respaldo automático hace una copia al día a partir de
  `BACKUP_HORA`; si a esa hora el servidor estaba apagado, la hace al arrancar, y si falla reintenta cada hora. Las copias
  viejas solo se borran si Node ve la carpeta (SQL Server en el mismo equipo); si no, la pantalla «Respaldos» lo avisa.
  `BACKUP_COPIA_DIR` (opcional): segunda carpeta (USB o red) que recibe otra copia (`COPY_ONLY`) de cada respaldo; si
  falla, el principal ya quedó hecho y se anota el error con origen «copia».
- Azure (opcional): si `DB_SERVER` termina en `.database.windows.net`, `db.js` cifra la conexión y reintenta mientras
  una base pausada despierta. En App Service (variable `WEBSITE_SITE_NAME`), el límite de intentos de inicio de sesión
  usa la IP del visitante que reporta Azure. Azure SQL no admite `BACKUP DATABASE`: ahí va `BACKUP_HORA=no`.
- Nunca escribas en el código ni en los scripts SQL contraseñas reales o valores del `.env`.

## Estructura

- `server.js`: todo el backend, dividido en secciones `/* ---------- Nombre ---------- */` (seguridad, usuarios,
  respaldos, alumnos, pagos y bitácora, promoción, informática —cursos, agenda de Ofimática y certificados—,
  asistencias, actividades por área, listas de Vinculación, Desarrollo del Estudiante y Mantenimiento, y arranque).
- `db.js`: pool de conexión a SQL Server (`{ sql, poolPromise }`). Si SQL Server todavía no responde (al encender la
  computadora), reintenta cada 10 s durante 2 minutos; un usuario o contraseña incorrectos fallan de inmediato.
- `servicio.js`: instala, reinicia, quita o revisa el servicio de Windows.
- `reglas-cuentas.js`: roles, regla del nombre de usuario y de la contraseña; lo usan `server.js` y `crear-usuario.js`.
- `public/index.html`: todo el frontend (HTML, CSS y JS en un solo archivo). jsPDF, jspdf-autotable, SheetJS (`xlsx`) y
  la letra Manrope (`@fontsource-variable/manrope`) son dependencias de npm que `server.js` sirve en `/vendor/...` (lista
  `LIBRERIAS`), así la app no necesita internet. No agregues recursos de CDN.
  Si se cambia su versión, se cambia en `package.json`; el arranque avisa si faltan (`npm install`).
- Diseño institucional: los colores son variables CSS de `:root` (verde Conalep `--brand` #007D67, guinda `--guinda`,
  dorado `--oro`), con su versión en `[data-theme="dark"]`; no pongas colores sueltos. El isotipo de Conalep (trazado del
  logotipo oficial), los iconos de línea (`i-...`) y las ilustraciones (`ilus-plantel`, `ilus-vacio`) son `<symbol>` SVG
  al inicio del `<body>` y se usan con `<svg><use href="#id"/></svg>`; desde JS, con `icono(id)` e `icoOpcion(id)`.
  Los PDF usan `COLOR_PDF`, `logoPdf()` y `marcaPdf()`. `public/favicon.svg` es el icono de la pestaña. Si existe
  `public/logo.png`, reemplaza al logotipo del encabezado (y del inicio de sesión en celular).
- `sql/`: scripts de la base, numerados en el orden en que se corren. Se ejecutan a mano en SSMS como `sa`, completos
  (Ctrl+A y F5).

## Convenciones

- Todo va en español: nombres, comentarios y mensajes al usuario. Los mensajes de error se responden en JSON
  (`{ error: "..." }`) y explican qué hacer.
- Cada ruta se protege con `auth` y `solo(...roles)`. `auth` vuelve a leer la cuenta en la base en cada petición, así que
  el rol que vale es el de la base, no el del token. Por área, el patrón es `[auth, solo("area", "admin")]` para ver y
  `[auth, solo("area")]` para escribir: el admin solo consulta.
- Las reglas del nombre de usuario (`USUARIO_RE`, 3 a 50) y de la contraseña (`errorContrasena`, hasta 72) son las mismas
  en «Usuarios», «Profesores» y `crear-usuario.js`. Un profesor con materias asignadas no se puede eliminar ni cambiar de
  rol: primero se asignan sus materias a otro.
- Los roles válidos están en `ROLES` (`reglas-cuentas.js`); la restricción `CK_usuarios_rol` de la base tiene que
  aceptarlos. Si agregas un rol, agrégalo también con un script SQL nuevo (y en `AREAS` de `index.html` si es un área).
- Sesiones: el token lleva la huella de la contraseña (`fp`); `auth` termina la sesión si la cuenta se desactiva, cambia
  de rol o cambia de contraseña. El login bloquea un rato tras varios intentos fallidos (en memoria).
- Las listas devuelven `{ filas, total, tope }` con `listaConTotal()`: `TOP (@tope)` de los registros más recientes y
  `COUNT(*) OVER() AS total_filas`. La pantalla avisa con `notaTope()` cuando no caben todos. Nunca cortes una lista en
  silencio ni la ordenes del más viejo al más nuevo antes del `TOP`.
- Valida en el servidor el largo de cada texto contra su columna (y pon `maxlength` igual en el formulario), para que
  un dato largo dé un mensaje claro y no «Error del servidor». Usa `textoCampo()`; nunca recortes con `.slice()` en
  silencio. Las funciones `leer...()` devuelven `{ d }` o `{ error }` con un mensaje que dice qué campo corregir.
- Las búsquedas de texto usan `CHARINDEX(@q, columna ${SIN_ACENTOS})` para no distinguir acentos.
- Las consultas siempre usan parámetros (`.input(...)`). Nunca concatenes datos del usuario en SQL.
- Los cambios a pagos pasan solo por `crearPago()` y `cambiarPago()`, que escriben en `bitacora_pagos` dentro de la
  misma transacción.
- Las listas propias de Vinculación (prácticas y servicio social), Desarrollo del Estudiante (becas y seguimiento) y
  Mantenimiento (fallas y preventivo) comparten código: `LISTAS_AREA` y `rutasDeLista()` en `server.js`, y `MODULOS` con la
  pantalla `view-mod` en `index.html`. Una lista nueva de ese estilo se agrega en los dos lados (las opciones deben coincidir)
  y en un script SQL. El área escribe y el admin solo consulta, también las notas de orientación educativa.
  Estas tres áreas ya no registran actividades: en `server.js` las áreas con actividades son `AREAS_CON_ACTIVIDADES`, y en
  `index.html` `tieneActividades(area)` (las que no tienen `MODULOS`). Sus actividades viejas siguen en `actividades_area`.
- Lo pendiente de esas listas (fallas abiertas, preventivo atrasado, becas por vencer, prácticas por actualizar) es una
  condición SQL que se escribe una sola vez y sirve de filtro (`grupos`) y de cifra (`avisos`, que cuenta `contarAvisos()`
  para `GET /api/areas/avisos` y el panel del admin). En `index.html`, `MODULOS[clave].avisos` lo convierte en las etiquetas de
  cada tarjeta y los renglones del panel del admin (con el filtro que abre la lista); la `clave` es la misma en los dos lados.
  Los botones de cada renglón («Se hizo», «Concluir», «Resolver», «Renovar») van en `MODULOS[clave].rapidos`.
- Cada cambio de esquema va en un script SQL nuevo con el siguiente número (`sql/18-...sql`) que se pueda correr más
  de una vez (`IF COL_LENGTH(...) IS NULL`, `IF OBJECT_ID(...) IS NULL`). Los scripts nunca deben borrar datos ni
  rehacer `CK_usuarios_rol` con una lista fija (solo agregar roles, como hace el 11). La cuenta de la app
  (`app_conalep`) solo lee y escribe datos, no puede cambiar tablas: el servidor comprueba las columnas nuevas con
  `hayColumnas()` (y las tablas nuevas con `hayTabla()`), sigue funcionando sin ellas y su aviso nombra el script que falta.
  Agrega esa comprobación a `revisarSistema()`: sus avisos salen en la consola al arrancar y en «Estado del sistema» del
  panel del admin (`GET /api/panel`). Si creas o renombras un script, actualiza también esos mensajes en `server.js`.
- Cualquier cuenta cambia su propia contraseña con «Mi contraseña» (`POST /api/mi-contrasena`, pide la actual y devuelve
  un token nuevo); el admin restablece la de otros en «Usuarios». La contraseña que pone el admin es temporal por defecto
  (`usuarios.cambiar_contrasena`): hasta cambiarla, `auth` solo deja usar `/api/mi-contrasena` (403 con
  `cambiar_contrasena: true`).
- Un pago capturado por error se marca «Cancelado» (no se borra): no cuenta en totales ni adeudos y sigue en la bitácora.
  Los pagos de un grupo completo se crean con `insertarPago()` dentro de una sola transacción.

## Base de datos

Instalación nueva: correr los scripts de `sql/` en orden, del 01 al 17. Después, crear el primer admin con
`crear-usuario.js`. Para poner al día una base que ya existe basta `sql/actualizar-todo.sql` (corre del 03 al 17; en
SSMS con el modo SQLCMD activado y la ruta de la carpeta `sql` escrita al inicio).

| Script | Qué hace |
|---|---|
| `01-crear-base.sql` | Base `ConalepPagos`, tablas base y `CK_usuarios_rol` con los 12 roles. Solo en un servidor sin la base |
| `02-usuario-app.sql` | Login y usuario `app_conalep` (lectura y escritura). La contraseña se escribe al correrlo, no se guarda |
| `03-alumnos-genero.sql` | Columna `alumnos.genero` |
| `04-promocion.sql` | `promocion_actividades` |
| `05-informatica.sql` | `curso_registros` |
| `06-actividades-area.sql` | `actividades_area` |
| `07-asistencias.sql` | Materias, horarios, días sin clase y pase de lista; agrega el rol `profesor` |
| `08-eliminar-profesores.sql` | Borrar profesores conservando sus pases de lista |
| `09-eliminar-materias.sql` | Borrar materias conservando sus pases de lista |
| `10-bitacora-pagos.sql` | `bitacora_pagos` (la app solo puede agregar y leer) |
| `11-usuarios-respaldos.sql` | `usuarios.activo`, `respaldos_log`, roles que falten y permiso de respaldo |
| `12-rastro-cambios.sql` | Quién y cuándo cambió «Pagó»/«Concluyó» en los cursos y quién corrigió un pase de lista |
| `13-alumnos-estatus.sql` | `alumnos.estatus` (Activo, Baja, Egresado); solo los activos salen en el pase de lista |
| `14-ofimatica-certificados.sql` | `curso_sesiones` (agenda de Ofimática) y `curso_certificados` (uno por alumno de curso que concluyó y pagó) |
| `15-indices.sql` | Índices para las listas y búsquedas (solo velocidad; el servidor avisa al arrancar si faltan) |
| `16-pagos-cuentas.sql` | Estado «Cancelado» en pagos y gastos, `conceptos_pago` (catálogo) y `usuarios.cambiar_contrasena` (contraseña temporal) |
| `17-seguimiento-areas.sql` | Prácticas y servicio social, becas, seguimiento (IMSS y orientación), fallas y mantenimiento preventivo |
| `actualizar-todo.sql` | Corre del 03 al 17 de una vez (modo SQLCMD con `:r`) |
| `datos-ejemplo.sql` | Opcional, solo para pruebas: alumnos, pagos y gastos de ejemplo |

Del 02 al 17 se pueden volver a correr sin dañar una base que ya funciona: solo agregan lo que falta. Las tablas
`informatica_alumnos`, `asistencia_registros`, `informatica_materias` y `certificados` que puedan quedar de versiones
anteriores no las usa `server.js`.
