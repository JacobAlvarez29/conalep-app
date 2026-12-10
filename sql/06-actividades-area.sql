-- Paso 6: tabla de actividades de las áreas (mantenimiento, vinculación, cajas, etc.).
-- Ejecútalo en SSMS como sa y COMPLETO: Ctrl+A y luego F5. Si lo corres otra vez no pasa nada:
-- en una base que ya tenía la tabla solo agrega o ajusta lo que falte.
-- Los roles de las áreas ya los permite CK_usuarios_rol (paso 1; en bases anteriores, paso 11).
USE ConalepPagos;
GO

-- Un renglón por actividad registrada por un área. porcentaje es el «Status» que se ve en pantalla
-- (0 a 100). Las columnas status y rol quedaron de versiones anteriores y server.js no las usa.
IF OBJECT_ID('dbo.actividades_area', 'U') IS NULL
CREATE TABLE dbo.actividades_area (
    id INT IDENTITY(1,1) PRIMARY KEY,
    area NVARCHAR(100) NULL,            -- rol del área que registró la actividad
    dia DATE NOT NULL,
    actividad NVARCHAR(MAX) NOT NULL,
    responsable NVARCHAR(250) NULL,
    porcentaje INT NULL,
    status INT DEFAULT 0,
    observaciones NVARCHAR(MAX) NULL,
    rol NVARCHAR(50) NULL,              -- columna anterior; server.js ya no la usa
    fecha_creacion DATETIME DEFAULT GETDATE()
);
GO

-- Bases que tenían la versión anterior de la tabla.
IF COL_LENGTH('dbo.actividades_area', 'porcentaje') IS NULL
    ALTER TABLE dbo.actividades_area ADD porcentaje INT NULL;
GO
IF COL_LENGTH('dbo.actividades_area', 'area') IS NULL
    ALTER TABLE dbo.actividades_area ADD area NVARCHAR(100) NULL;
GO
ALTER TABLE dbo.actividades_area ALTER COLUMN rol NVARCHAR(50) NULL;
GO
