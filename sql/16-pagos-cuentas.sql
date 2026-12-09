-- Paso 16: pagos cancelados, catálogo de conceptos de pago y contraseñas temporales.
--   · pagos_alumnos.estado y gastos_plantel.estado aceptan también «Cancelado» (un pago capturado por error se cancela
--     en lugar de borrarse; sigue en la bitácora y no cuenta en los totales ni en los adeudos).
--   · conceptos_pago: los conceptos que se cobran seguido (inscripción, credencial...) con su monto, para elegirlos al
--     registrar un pago o al hacer un cobro a todo un grupo.
--   · usuarios.cambiar_contrasena: 1 = la contraseña la puso el admin y la persona debe cambiarla al entrar.
-- Ejecútalo en SSMS como sa y COMPLETO: Ctrl+A y luego F5. Si lo corres otra vez no pasa nada: solo agrega lo que falta.
-- No borra datos. Mientras no se ejecute, la app funciona igual y la pantalla de cada función pide correr este script.
USE ConalepPagos;
GO

-- 1) Estado «Cancelado». La restricción anterior de cada tabla (la del paso 1, con nombre automático) solo aceptaba
--    Pagado y Pendiente: se cambia por una con nombre fijo que acepta los tres. Si ya está, no se toca.
DECLARE @tabla SYSNAME, @nueva SYSNAME, @vieja SYSNAME, @sql NVARCHAR(MAX);
DECLARE tablas CURSOR LOCAL FAST_FORWARD FOR
    SELECT t, n FROM (VALUES (N'pagos_alumnos', N'CK_pagos_alumnos_estado'),
                             (N'gastos_plantel', N'CK_gastos_plantel_estado')) AS x (t, n);
OPEN tablas;
FETCH NEXT FROM tablas INTO @tabla, @nueva;
WHILE @@FETCH_STATUS = 0
BEGIN
    IF OBJECT_ID(N'dbo.' + @nueva) IS NULL
    BEGIN
        BEGIN TRY
            BEGIN TRAN;
            -- Las restricciones CHECK que hoy limitan la columna estado de esa tabla.
            WHILE 1 = 1
            BEGIN
                SET @vieja = NULL;
                SELECT TOP (1) @vieja = cc.name
                FROM sys.check_constraints AS cc
                JOIN sys.columns AS c ON c.object_id = cc.parent_object_id AND c.column_id = cc.parent_column_id
                WHERE cc.parent_object_id = OBJECT_ID(N'dbo.' + @tabla) AND c.name = N'estado';
                IF @vieja IS NULL BREAK;
                SET @sql = N'ALTER TABLE dbo.' + QUOTENAME(@tabla) + N' DROP CONSTRAINT ' + QUOTENAME(@vieja);
                EXEC (@sql);
            END
            SET @sql = N'ALTER TABLE dbo.' + QUOTENAME(@tabla) + N' WITH CHECK ADD CONSTRAINT ' + QUOTENAME(@nueva)
                     + N' CHECK (estado IN (''Pagado'', ''Pendiente'', ''Cancelado''))';
            EXEC (@sql);
            COMMIT;
            PRINT @tabla + N': ahora acepta el estado Cancelado.';
        END TRY
        BEGIN CATCH
            IF @@TRANCOUNT > 0 ROLLBACK;
            THROW;
        END CATCH
    END
    ELSE PRINT @tabla + N': ya aceptaba el estado Cancelado.';
    FETCH NEXT FROM tablas INTO @tabla, @nueva;
END
CLOSE tablas;
DEALLOCATE tablas;
GO

-- 2) Catálogo de conceptos de pago. tipo: alumnos (pagos de alumnos) o plantel (gastos del plantel).
IF OBJECT_ID('dbo.conceptos_pago') IS NULL
CREATE TABLE dbo.conceptos_pago (
    id        INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_conceptos_pago PRIMARY KEY,
    tipo      NVARCHAR(10)  NOT NULL CONSTRAINT CK_conceptos_pago_tipo CHECK (tipo IN ('alumnos', 'plantel')),
    concepto  NVARCHAR(100) NOT NULL,                                   -- mismo largo que pagos_alumnos.concepto
    monto     DECIMAL(10,2) NOT NULL CONSTRAINT CK_conceptos_pago_monto CHECK (monto > 0),
    activo    BIT           NOT NULL CONSTRAINT DF_conceptos_pago_activo DEFAULT (1),
    CONSTRAINT UQ_conceptos_pago UNIQUE (tipo, concepto)
);
GO

-- 3) Contraseña temporal: las cuentas que ya existen no tienen que cambiarla.
IF COL_LENGTH('dbo.usuarios', 'cambiar_contrasena') IS NULL
    ALTER TABLE dbo.usuarios ADD cambiar_contrasena BIT NOT NULL
        CONSTRAINT DF_usuarios_cambiar_contrasena DEFAULT (0);
GO

-- 4) Verificación: deben salir las dos restricciones nuevas, la tabla conceptos_pago y la columna nueva.
SELECT name AS restriccion FROM sys.check_constraints
WHERE name IN ('CK_pagos_alumnos_estado', 'CK_gastos_plantel_estado');
SELECT OBJECT_ID('dbo.conceptos_pago') AS conceptos_pago_id,
       COL_LENGTH('dbo.usuarios', 'cambiar_contrasena') AS cambiar_contrasena;
GO
