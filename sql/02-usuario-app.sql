-- Paso 2: crea el login y el usuario app_conalep, que es la cuenta con la que se conecta server.js
-- (DB_USER y DB_PASSWORD del .env). Solo lee y escribe datos; no puede cambiar tablas.
-- ANTES DE EJECUTARLO escribe la contraseña en la línea de @contrasena (la misma que pondrás en DB_PASSWORD del .env).
-- No guardes el script con la contraseña escrita: bórrala después de ejecutarlo.
-- Ejecútalo en SSMS como sa y COMPLETO: Ctrl+A y luego F5. Si lo corres otra vez no pasa nada.
-- Los datos de ejemplo que antes venían aquí están ahora en datos-ejemplo.sql (opcional).
USE master;
GO
DECLARE @contrasena NVARCHAR(128) = N'';   -- <- escribe aquí la contraseña de app_conalep

-- 1) El login: la cuenta con la que se entra al servidor SQL.
IF NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = 'app_conalep')
BEGIN
    IF LEN(@contrasena) < 12
        THROW 50000, 'Escribe en @contrasena una contraseña de al menos 12 caracteres para app_conalep.', 1;
    DECLARE @sql NVARCHAR(MAX) = N'CREATE LOGIN app_conalep WITH PASSWORD = ' + QUOTENAME(@contrasena, '''') + N', CHECK_POLICY = OFF;';
    EXEC (@sql);
    PRINT 'Login app_conalep creado.';
END
ELSE IF LEN(@contrasena) > 0
BEGIN
    -- El login ya existe: si escribiste una contraseña, se la cambia (recuerda cambiarla también en el .env).
    DECLARE @cambio NVARCHAR(MAX) = N'ALTER LOGIN app_conalep WITH PASSWORD = ' + QUOTENAME(@contrasena, '''') + N';';
    EXEC (@cambio);
    PRINT 'Contraseña de app_conalep cambiada. Cámbiala también en DB_PASSWORD del .env y reinicia el servidor.';
END
GO
USE ConalepPagos;
GO
-- 2) El usuario dentro de ConalepPagos, con permiso para leer (db_datareader) y escribir (db_datawriter).
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = 'app_conalep')
    CREATE USER app_conalep FOR LOGIN app_conalep;
ALTER ROLE db_datareader ADD MEMBER app_conalep;
ALTER ROLE db_datawriter ADD MEMBER app_conalep;
GO
