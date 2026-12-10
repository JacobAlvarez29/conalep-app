-- Corre de una vez los scripts del 03 al 17, en orden, para dejar al día una base que ya existe.
-- Cada uno solo agrega lo que falte, así que no pasa nada si alguno ya se había ejecutado.
-- No incluye el 01 (crea la base: solo en un servidor nuevo) ni el 02 (pide escribir la contraseña de app_conalep).
--
-- Cómo correrlo en SSMS, como sa:
--   1. Menú Consulta (Query) > Modo SQLCMD (SQLCMD Mode). Sin ese modo, las líneas que empiezan con «:» dan error.
--   2. Cambia la ruta de abajo por la carpeta sql de la app en ESTA computadora (la de SQL Server), entre comillas.
--   3. Ctrl+A y F5. Si un script falla, se detiene ahí: el mensaje dice cuál fue.
:setvar CARPETA "C:\conalep-app\sql"
:on error exit

:r "$(CARPETA)\03-alumnos-genero.sql"
:r "$(CARPETA)\04-promocion.sql"
:r "$(CARPETA)\05-informatica.sql"
:r "$(CARPETA)\06-actividades-area.sql"
:r "$(CARPETA)\07-asistencias.sql"
:r "$(CARPETA)\08-eliminar-profesores.sql"
:r "$(CARPETA)\09-eliminar-materias.sql"
:r "$(CARPETA)\10-bitacora-pagos.sql"
:r "$(CARPETA)\11-usuarios-respaldos.sql"
:r "$(CARPETA)\12-rastro-cambios.sql"
:r "$(CARPETA)\13-alumnos-estatus.sql"
:r "$(CARPETA)\14-ofimatica-certificados.sql"
:r "$(CARPETA)\15-indices.sql"
:r "$(CARPETA)\16-pagos-cuentas.sql"
:r "$(CARPETA)\17-seguimiento-areas.sql"
GO
PRINT 'Listo: la base tiene todo lo de los scripts 03 al 17.';
