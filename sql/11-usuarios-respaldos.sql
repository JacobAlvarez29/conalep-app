-- Usuarios y respaldos: prepara la base para la pantalla «Usuarios» (cuentas activas o desactivadas y todos los roles)
-- y para los respaldos de la base de datos (el botón de respaldo y el respaldo automático de cada día).
-- Ejecuta este script UNA sola vez en SSMS (como sa) y COMPLETO: Ctrl+A y luego F5,
-- sin seleccionar solo una parte. Si lo corres otra vez no pasa nada: solo crea lo que falta.
-- Hazlo ANTES de encender la versión nueva de server.js: sin la columna usuarios.activo el servidor no arranca.
USE ConalepPagos;
GO

-- 1) Columna usuarios.activo: 1 = la cuenta puede entrar · 0 = desactivada. Las cuentas que ya existen quedan activas.
--    Las cuentas que ya estén desactivadas desde la pestaña «Profesores» (con la "!" al inicio de la contraseña guardada)
--    siguen desactivadas: el servidor respeta las dos marcas, así que este script no las toca.
IF COL_LENGTH('dbo.usuarios', 'activo') IS NULL
    ALTER TABLE dbo.usuarios ADD activo BIT NOT NULL CONSTRAINT DF_usuarios_activo DEFAULT (1);
GO

-- 2) Roles: la restricción CK_usuarios_rol solo deja guardar los roles que tiene en su lista.
--    Se conserva esa lista tal cual y solo se agregan los que falten de los 12 que ofrece la pantalla «Usuarios»:
--    admin, promocion, informatica, profesor, mantenimiento, servicios_escolares, desarrollo_estudiante, vinculacion,
--    formacion_tecnica, cajas, tutorias y deporte_cultura. Si la tabla no tiene esa restricción, no hay nada que cambiar.
DECLARE @def NVARCHAR(MAX), @faltan NVARCHAR(MAX) = N'', @sql NVARCHAR(MAX);

SELECT @def = cc.[definition]
FROM sys.check_constraints AS cc
WHERE cc.name = 'CK_usuarios_rol' AND cc.parent_object_id = OBJECT_ID('dbo.usuarios');

DECLARE @roles TABLE (rol NVARCHAR(30) NOT NULL);
INSERT INTO @roles (rol) VALUES
    (N'admin'), (N'promocion'), (N'informatica'), (N'profesor'),
    (N'mantenimiento'), (N'servicios_escolares'), (N'desarrollo_estudiante'), (N'vinculacion'),
    (N'formacion_tecnica'), (N'cajas'), (N'tutorias'), (N'deporte_cultura');

-- Los roles que todavía no aparecen en la restricción, ya escritos para un IN: N'cajas', N'tutorias', ...
SELECT @faltan = @faltan + CASE WHEN @faltan = N'' THEN N'' ELSE N', ' END + N'N''' + rol + N''''
FROM @roles
WHERE @def NOT LIKE N'%''' + rol + N'''%';

IF @def IS NULL
    PRINT 'AVISO: usuarios no tiene la restricción CK_usuarios_rol; todos los roles ya son válidos.';
ELSE IF @faltan = N''
    PRINT 'CK_usuarios_rol ya permite los 12 roles.';
ELSE
BEGIN
    BEGIN TRY
        BEGIN TRAN;
        ALTER TABLE dbo.usuarios DROP CONSTRAINT CK_usuarios_rol;
        SET @sql = N'ALTER TABLE dbo.usuarios WITH CHECK ADD CONSTRAINT CK_usuarios_rol CHECK ('
                 + @def + N' OR [rol] IN (' + @faltan + N'))';
        EXEC (@sql);
        COMMIT;
        PRINT 'CK_usuarios_rol ahora permite los 12 roles.';
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK;
        THROW;
    END CATCH
END
GO

-- 3) Bitácora de respaldos: un renglón por cada intento de respaldo (manual o automático), con su resultado.
--    Con ella la pantalla avisa si nunca se ha respaldado, si el último intento falló o si la última copia buena es vieja.
IF OBJECT_ID('dbo.respaldos_log', 'U') IS NULL
CREATE TABLE dbo.respaldos_log (
    id      INT IDENTITY(1,1) NOT NULL,
    fecha   DATETIME       NOT NULL CONSTRAINT DF_respaldos_log_fecha DEFAULT (GETDATE()),   -- cuándo se intentó
    ok      BIT            NOT NULL,                                                         -- 1 = copia hecha · 0 = falló
    archivo NVARCHAR(500)  NULL,                                                             -- ruta del archivo .bak (si salió bien)
    error   NVARCHAR(1000) NULL,                                                             -- mensaje de error (si falló)
    origen  NVARCHAR(20)   NOT NULL,                                                         -- 'manual' o 'automatico'
    CONSTRAINT PK_respaldos_log PRIMARY KEY (id)
);
GO

-- 4) Permiso para respaldar: la cuenta con la que se conecta el servidor (app_conalep) normalmente solo lee y escribe datos.
--    Para poder hacer BACKUP DATABASE necesita el rol db_backupoperator.
--    OJO: el archivo .bak lo escribe SQL Server con la cuenta de SU servicio, así que esa cuenta debe poder escribir en la
--    carpeta de respaldos (la que trae la instancia por defecto, o la que pongas en BACKUP_DIR dentro del archivo .env).
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = 'app_conalep')
    PRINT 'AVISO: no existe el usuario app_conalep en esta base; no se le dio permiso para respaldar.';
ELSE IF ISNULL(IS_ROLEMEMBER('db_backupoperator', 'app_conalep'), 0) = 1
    PRINT 'app_conalep ya puede respaldar (db_backupoperator).';
ELSE
BEGIN
    ALTER ROLE db_backupoperator ADD MEMBER app_conalep;
    PRINT 'app_conalep ahora puede respaldar (db_backupoperator).';
END
GO

-- 5) Verificación. Deben salir, en este orden:
--    · la columna activo (tipo bit, acepta_null = 0);
--    · la tabla respaldos_log con 6 columnas;
--    · la restricción CK_usuarios_rol con los 12 roles en su definición;
--    · los roles de app_conalep: db_backupoperator, db_datareader y db_datawriter.
SELECT c.name AS columna, TYPE_NAME(c.user_type_id) AS tipo, c.is_nullable AS acepta_null
FROM sys.columns c
WHERE c.object_id = OBJECT_ID('dbo.usuarios') AND c.name = 'activo';

SELECT t.name AS tabla,
       (SELECT COUNT(*) FROM sys.columns c WHERE c.object_id = t.object_id) AS columnas
FROM sys.tables t
WHERE t.name = 'respaldos_log';

SELECT name, [definition]
FROM sys.check_constraints
WHERE name = 'CK_usuarios_rol';

SELECT m.name AS cuenta, r.name AS rol
FROM sys.database_role_members drm
JOIN sys.database_principals r ON r.principal_id = drm.role_principal_id
JOIN sys.database_principals m ON m.principal_id = drm.member_principal_id
WHERE m.name = 'app_conalep'
ORDER BY r.name;
GO