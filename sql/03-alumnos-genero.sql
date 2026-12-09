-- Paso 3: agrega la columna genero a alumnos. Si lo corres otra vez no pasa nada.
USE ConalepPagos;
GO
IF COL_LENGTH('alumnos', 'genero') IS NULL
    ALTER TABLE alumnos ADD genero NVARCHAR(10) NULL;
GO
