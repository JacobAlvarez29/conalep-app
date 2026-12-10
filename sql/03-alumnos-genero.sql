-- Paso 3: agrega la columna genero a alumnos. Si lo corres otra vez no pasa nada.
USE ConalepPagos;
GO
-- El IF permite correr el script varias veces: la columna solo se agrega si falta.
IF COL_LENGTH('alumnos', 'genero') IS NULL
    ALTER TABLE alumnos ADD genero NVARCHAR(10) NULL;
GO
