-- Eliminar cuentas de profesores sin perder los pases de lista que registraron
-- Ejecuta este script UNA sola vez en SSMS (como sa) y COMPLETO: Ctrl+A y luego F5,
-- sin seleccionar solo una parte. Si lo corres otra vez no pasa nada: solo hace lo que falta.
--
-- Qué hace:
--   1) Agrega lista_sesiones.registrado_por_nombre: el usuario del profesor que pasó lista. La aplicación
--      lo guarda justo antes de eliminar una cuenta, para que el pase siga mostrando quién lo registró.
--   2) Cambia la llave foránea lista_sesiones.registrado_por -> usuarios para que, al eliminar la cuenta,
--      el pase de lista NO se borre ni bloquee el borrado: solo se queda sin cuenta (registrado_por = NULL).
-- Los pases de lista y sus asistencias no se borran ni se modifican (solo se completa el nombre).
USE ConalepPagos;
GO

-- 1) Columna con el nombre de quien registró el pase.
IF COL_LENGTH('dbo.lista_sesiones', 'registrado_por_nombre') IS NULL
    ALTER TABLE dbo.lista_sesiones ADD registrado_por_nombre NVARCHAR(50) NULL;
GO

-- 2) Se guarda desde ya el nombre en los pases que existen (así se conserva aunque una cuenta
--    se elimine por otro medio, por ejemplo directamente desde SSMS).
UPDATE s
SET    s.registrado_por_nombre = u.usuario
FROM   dbo.lista_sesiones AS s
JOIN   dbo.usuarios       AS u ON u.id = s.registrado_por
WHERE  s.registrado_por_nombre IS NULL;
PRINT 'Pases de lista con el nombre guardado: ' + CAST(@@ROWCOUNT AS NVARCHAR(20));
GO

-- 3) La llave foránea pasa a ON DELETE SET NULL. Se busca la que ya existe (sea cual sea su nombre),
--    se reemplaza dentro de una transacción y, si algo falla, se deja todo como estaba.
DECLARE @fk SYSNAME, @accion NVARCHAR(60), @sql NVARCHAR(MAX);

SELECT @fk = fk.name, @accion = fk.delete_referential_action_desc
FROM   sys.foreign_keys        AS fk
JOIN   sys.foreign_key_columns AS fkc ON fkc.constraint_object_id = fk.object_id
JOIN   sys.columns             AS c   ON c.object_id = fkc.parent_object_id
                                     AND c.column_id = fkc.parent_column_id
WHERE  fk.parent_object_id     = OBJECT_ID('dbo.lista_sesiones')
  AND  fk.referenced_object_id = OBJECT_ID('dbo.usuarios')
  AND  c.name = 'registrado_por';

IF @fk IS NOT NULL AND @accion = N'SET_NULL'
    PRINT 'La llave foranea ' + @fk + ' ya tiene ON DELETE SET NULL; no hay nada que cambiar.';
ELSE
BEGIN
    BEGIN TRY
        BEGIN TRAN;
        IF @fk IS NOT NULL
        BEGIN
            SET @sql = N'ALTER TABLE dbo.lista_sesiones DROP CONSTRAINT ' + QUOTENAME(@fk);
            EXEC (@sql);
        END
        ALTER TABLE dbo.lista_sesiones WITH CHECK
            ADD CONSTRAINT FK_sesiones_usuario FOREIGN KEY (registrado_por)
            REFERENCES dbo.usuarios (id) ON DELETE SET NULL;
        COMMIT;
        PRINT 'Listo: ahora se pueden eliminar cuentas de profesores y sus pases de lista se conservan.';
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK;
        THROW;
    END CATCH
END
GO

-- 4) Verificación: la llave debe decir SET_NULL y la columna del nombre debe medir 100.
SELECT fk.name AS llave_foranea,
       fk.delete_referential_action_desc AS al_eliminar_la_cuenta
FROM   sys.foreign_keys AS fk
WHERE  fk.parent_object_id     = OBJECT_ID('dbo.lista_sesiones')
  AND  fk.referenced_object_id = OBJECT_ID('dbo.usuarios');

SELECT COL_LENGTH('dbo.lista_sesiones', 'registrado_por_nombre') AS columna_nombre;
GO