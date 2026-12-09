-- Eliminar materias sin perder los pases de lista que ya se guardaron
-- Ejecuta este script UNA sola vez en SSMS (como sa) y COMPLETO: Ctrl+A y luego F5,
-- sin seleccionar solo una parte. Si lo corres otra vez no pasa nada: solo hace lo que falta.
--
-- Por que: hoy la base no deja eliminar una materia que ya tiene pases de lista (la llave foranea
-- lista_sesiones.materia_id -> materias lo impide). Si la escuela cambia su plan de estudios y hay que
-- quitar materias, sus pases de lista tienen que conservarse.
--
-- Que hace:
--   1) Quita esa llave foranea. Los pases conservan su materia_id como numero de la materia que ya no existe
--      (materias.id es IDENTITY: ese numero no se vuelve a usar para otra materia). La restriccion
--      UQ_sesiones_materia_fecha (un solo pase por materia y fecha) se queda como esta.
--   2) Agrega lista_sesiones.materia_nombre y lista_sesiones.materia_grupo: el nombre y el grupo de la materia.
--      La aplicacion los guarda justo antes de eliminar una materia, para que sus pases sigan diciendo de que
--      materia eran (en «Asistencias registradas» salen con la nota «materia eliminada»).
--   3) Guarda desde ya el nombre y el grupo en los pases que existen.
-- Los pases de lista y sus asistencias no se borran ni se modifican (solo se completan el nombre y el grupo de la materia).
USE ConalepPagos;
GO

-- 1) Quitar la llave foranea de lista_sesiones.materia_id hacia materias (se busca por sus columnas, sea cual sea su nombre).
DECLARE @fk SYSNAME, @sql NVARCHAR(MAX), @quitadas INT = 0;

WHILE 1 = 1
BEGIN
    SET @fk = NULL;

    SELECT TOP (1) @fk = fk.name
    FROM   sys.foreign_keys        AS fk
    JOIN   sys.foreign_key_columns AS fkc ON fkc.constraint_object_id = fk.object_id
    JOIN   sys.columns             AS c   ON c.object_id = fkc.parent_object_id
                                         AND c.column_id = fkc.parent_column_id
    WHERE  fk.parent_object_id     = OBJECT_ID('dbo.lista_sesiones')
      AND  fk.referenced_object_id = OBJECT_ID('dbo.materias')
      AND  c.name = 'materia_id';

    IF @fk IS NULL BREAK;

    SET @sql = N'ALTER TABLE dbo.lista_sesiones DROP CONSTRAINT ' + QUOTENAME(@fk);
    EXEC (@sql);
    SET @quitadas = @quitadas + 1;
    PRINT 'Llave foranea quitada: ' + @fk;
END

IF @quitadas = 0
    PRINT 'lista_sesiones ya no tiene llave foranea hacia materias; no hay nada que quitar.';
GO

-- 2) Columnas con el nombre y el grupo de la materia (la aplicacion revisa que existan las dos).
IF COL_LENGTH('dbo.lista_sesiones', 'materia_nombre') IS NULL
    ALTER TABLE dbo.lista_sesiones ADD materia_nombre NVARCHAR(100) NULL;
GO

IF COL_LENGTH('dbo.lista_sesiones', 'materia_grupo') IS NULL
    ALTER TABLE dbo.lista_sesiones ADD materia_grupo NVARCHAR(10) NULL;
GO

-- 3) Se guardan desde ya el nombre y el grupo en los pases que existen (asi se conservan aunque una materia
--    se elimine por otro medio, por ejemplo directamente desde SSMS).
UPDATE s
SET    s.materia_nombre = m.nombre,
       s.materia_grupo  = m.grupo
FROM   dbo.lista_sesiones AS s
JOIN   dbo.materias       AS m ON m.id = s.materia_id
WHERE  s.materia_nombre IS NULL OR s.materia_grupo IS NULL;
PRINT 'Pases de lista con la materia guardada: ' + CAST(@@ROWCOUNT AS NVARCHAR(20));
GO

-- 4) Verificacion: llaves_hacia_materias debe ser 0, materia_nombre debe medir 200 y materia_grupo 20
--    (los bytes de NVARCHAR(100) y NVARCHAR(10)), y pases_sin_materia_guardada debe ser 0.
SELECT (SELECT COUNT(*)
        FROM   sys.foreign_keys AS fk
        WHERE  fk.parent_object_id     = OBJECT_ID('dbo.lista_sesiones')
          AND  fk.referenced_object_id = OBJECT_ID('dbo.materias'))   AS llaves_hacia_materias,
       COL_LENGTH('dbo.lista_sesiones', 'materia_nombre')             AS materia_nombre,
       COL_LENGTH('dbo.lista_sesiones', 'materia_grupo')              AS materia_grupo,
       (SELECT COUNT(*) FROM dbo.lista_sesiones)                      AS pases,
       (SELECT COUNT(*)
        FROM   dbo.lista_sesiones
        WHERE  materia_nombre IS NULL OR materia_grupo IS NULL)       AS pases_sin_materia_guardada;
GO