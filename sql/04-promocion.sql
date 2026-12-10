-- Paso 4: tabla de actividades de Promoción.
-- Ejecútalo en SSMS como sa y COMPLETO: Ctrl+A y luego F5. Si lo corres otra vez no pasa nada:
-- en una base que ya tenía la tabla solo agrega o ajusta lo que falte.
USE ConalepPagos;
GO

-- Un renglón por actividad registrada en Promoción. tipo es una de las tarjetas del menú y
-- porcentaje, el avance de 0 a 100. lugar y cantidad quedaron de la versión anterior: la app ya no las llena.
IF OBJECT_ID('dbo.promocion_actividades', 'U') IS NULL
CREATE TABLE dbo.promocion_actividades (
    id INT IDENTITY(1,1) PRIMARY KEY,
    tipo NVARCHAR(40) NOT NULL
        CHECK (tipo IN ('Citas domiciliarias', 'Pegado de carteles', 'Entrega de folletos',
                        'Perifoneo', 'Visitas guiadas', 'Visitas a la escuela secundaria', 'Otros')),
    detalle NVARCHAR(60) NULL,          -- Para "Otros": Expo, Carnaval u Otro
    actividad NVARCHAR(150) NULL,
    lugar NVARCHAR(120) NULL,           -- Lugar o zona (ya no se pide)
    cantidad INT NULL CHECK (cantidad >= 0),
    fecha DATE NOT NULL DEFAULT GETDATE(),
    responsable NVARCHAR(80) NULL,
    notas NVARCHAR(300) NULL,
    porcentaje INT NULL CHECK (porcentaje >= 0 AND porcentaje <= 100)
);
GO

-- Bases que tenían la versión anterior de la tabla.
IF COL_LENGTH('dbo.promocion_actividades', 'porcentaje') IS NULL
    ALTER TABLE dbo.promocion_actividades ADD porcentaje INT NULL;
GO
IF COL_LENGTH('dbo.promocion_actividades', 'actividad') IS NULL
    ALTER TABLE dbo.promocion_actividades ADD actividad NVARCHAR(150) NULL;
GO
-- El lugar dejó de ser obligatorio.
ALTER TABLE dbo.promocion_actividades ALTER COLUMN lugar NVARCHAR(120) NULL;
GO
