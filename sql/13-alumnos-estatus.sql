-- Paso 13: estatus de cada alumno (Activo, Baja o Egresado).
-- Los alumnos que no están activos ya no salen en el pase de lista de su grupo, pero su historial se conserva.
-- Todos los alumnos que ya existen quedan como Activo.
-- Ejecútalo en SSMS como sa y COMPLETO: Ctrl+A y luego F5. Si lo corres otra vez no pasa nada: solo crea lo que falta.
USE ConalepPagos;
GO

IF COL_LENGTH('dbo.alumnos', 'estatus') IS NULL
    ALTER TABLE dbo.alumnos ADD estatus NVARCHAR(10) NOT NULL
        CONSTRAINT DF_alumnos_estatus DEFAULT ('Activo')
        CONSTRAINT CK_alumnos_estatus CHECK (estatus IN ('Activo', 'Baja', 'Egresado'));
GO

-- Verificación: debe salir cuántos alumnos hay con cada estatus.
SELECT estatus, COUNT(*) AS alumnos FROM dbo.alumnos GROUP BY estatus;
GO
