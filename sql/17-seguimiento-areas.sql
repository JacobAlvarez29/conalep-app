-- Paso 17: registros propios de tres áreas (en lugar de actividades).
--   · vinc_practicas  (Vinculación): prácticas profesionales y servicio social de cada alumno.
--   · de_becas        (Desarrollo del Estudiante): becas con su tipo, vigencia y estado.
--   · de_seguimiento  (Desarrollo del Estudiante): seguro facultativo (IMSS) y orientación educativa, con fecha y nota.
--   · mant_fallas     (Mantenimiento): reportes de fallas con prioridad y estado.
--   · mant_preventivo (Mantenimiento): calendario de mantenimiento preventivo (aulas, talleres, baños, aires).
-- Ejecútalo en SSMS como sa y COMPLETO: Ctrl+A y luego F5. Si lo corres otra vez no pasa nada: solo crea lo que falta.
-- Mientras no se ejecute, la app funciona igual; las pantallas nuevas piden correr este script.
USE ConalepPagos;
GO
-- Los índices con condición (WHERE) lo necesitan; SSMS ya lo trae encendido.
SET QUOTED_IDENTIFIER ON;
GO

-- En las cinco tablas, registrado_por y registrado_el dicen quién capturó el registro y cuándo.
-- Los textos con N'...' deben coincidir con las opciones de server.js y de index.html.
--
-- Prácticas profesionales y servicio social: un renglón por alumno y periodo.
IF OBJECT_ID('dbo.vinc_practicas') IS NULL
CREATE TABLE dbo.vinc_practicas (
    id               INT IDENTITY(1,1) PRIMARY KEY,
    matricula        NVARCHAR(15)  NOT NULL
        CONSTRAINT FK_vinc_practicas_alumno REFERENCES dbo.alumnos (matricula),
    tipo             NVARCHAR(30)  NOT NULL
        CONSTRAINT CK_vinc_practicas_tipo CHECK (tipo IN (N'Prácticas profesionales', N'Servicio social')),
    empresa          NVARCHAR(150) NOT NULL,
    horas_requeridas INT           NOT NULL,
    horas_cumplidas  INT           NOT NULL CONSTRAINT DF_vinc_practicas_cumplidas DEFAULT (0),
    fecha_inicio     DATE          NOT NULL,
    fecha_fin        DATE          NULL,
    estado           NVARCHAR(12)  NOT NULL CONSTRAINT DF_vinc_practicas_estado DEFAULT (N'En curso')
        CONSTRAINT CK_vinc_practicas_estado CHECK (estado IN (N'Por iniciar', N'En curso', N'Concluido', N'Cancelado')),
    observaciones    NVARCHAR(300) NULL,
    registrado_por   NVARCHAR(50)  NULL,
    registrado_el    DATETIME      NOT NULL CONSTRAINT DF_vinc_practicas_registro DEFAULT (GETDATE()),
    CONSTRAINT CK_vinc_practicas_horas CHECK (horas_requeridas > 0 AND horas_cumplidas >= 0),
    CONSTRAINT CK_vinc_practicas_fechas CHECK (fecha_fin IS NULL OR fecha_fin >= fecha_inicio)
);
GO
-- Un alumno no puede tener dos registros abiertos del mismo tipo (los concluidos y cancelados no cuentan).
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_vinc_practicas_abierta' AND object_id = OBJECT_ID('dbo.vinc_practicas'))
    CREATE UNIQUE INDEX UX_vinc_practicas_abierta ON dbo.vinc_practicas (matricula, tipo)
        WHERE estado IN (N'Por iniciar', N'En curso');
GO

-- Becas: un renglón por beca y periodo de vigencia (renovar crea otro renglón).
IF OBJECT_ID('dbo.de_becas') IS NULL
CREATE TABLE dbo.de_becas (
    id             INT IDENTITY(1,1) PRIMARY KEY,
    matricula      NVARCHAR(15)  NOT NULL
        CONSTRAINT FK_de_becas_alumno REFERENCES dbo.alumnos (matricula),
    tipo           NVARCHAR(80)  NOT NULL,
    vigencia_desde DATE          NOT NULL,
    vigencia_hasta DATE          NOT NULL,
    estado         NVARCHAR(12)  NOT NULL CONSTRAINT DF_de_becas_estado DEFAULT (N'En trámite')
        CONSTRAINT CK_de_becas_estado CHECK (estado IN (N'En trámite', N'Activa', N'Suspendida', N'Rechazada', N'Cancelada')),
    observaciones  NVARCHAR(300) NULL,
    registrado_por NVARCHAR(50)  NULL,
    registrado_el  DATETIME      NOT NULL CONSTRAINT DF_de_becas_registro DEFAULT (GETDATE()),
    CONSTRAINT CK_de_becas_vigencia CHECK (vigencia_hasta >= vigencia_desde)
);
GO
-- La misma beca del mismo periodo no se captura dos veces.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_de_becas_periodo' AND object_id = OBJECT_ID('dbo.de_becas'))
    CREATE UNIQUE INDEX UX_de_becas_periodo ON dbo.de_becas (matricula, tipo, vigencia_desde);
GO

-- Seguimiento: cada atención o trámite de un alumno, con su fecha y nota.
IF OBJECT_ID('dbo.de_seguimiento') IS NULL
CREATE TABLE dbo.de_seguimiento (
    id             INT IDENTITY(1,1) PRIMARY KEY,
    matricula      NVARCHAR(15)  NOT NULL
        CONSTRAINT FK_de_seguimiento_alumno REFERENCES dbo.alumnos (matricula),
    tipo           NVARCHAR(30)  NOT NULL
        CONSTRAINT CK_de_seguimiento_tipo CHECK (tipo IN (N'Seguro facultativo (IMSS)', N'Orientación educativa')),
    fecha          DATE          NOT NULL,
    nota           NVARCHAR(500) NOT NULL,
    registrado_por NVARCHAR(50)  NULL,
    registrado_el  DATETIME      NOT NULL CONSTRAINT DF_de_seguimiento_registro DEFAULT (GETDATE())
);
GO

-- Fallas reportadas; fecha_resuelta y solucion se llenan al resolverlas.
IF OBJECT_ID('dbo.mant_fallas') IS NULL
CREATE TABLE dbo.mant_fallas (
    id             INT IDENTITY(1,1) PRIMARY KEY,
    fecha          DATE          NOT NULL,
    lugar          NVARCHAR(80)  NOT NULL,
    descripcion    NVARCHAR(300) NOT NULL,
    reporta        NVARCHAR(80)  NULL,
    prioridad      NVARCHAR(6)   NOT NULL CONSTRAINT DF_mant_fallas_prioridad DEFAULT (N'Media')
        CONSTRAINT CK_mant_fallas_prioridad CHECK (prioridad IN (N'Alta', N'Media', N'Baja')),
    estado         NVARCHAR(12)  NOT NULL CONSTRAINT DF_mant_fallas_estado DEFAULT (N'Pendiente')
        CONSTRAINT CK_mant_fallas_estado CHECK (estado IN (N'Pendiente', N'En proceso', N'Resuelta', N'Cancelada')),
    responsable    NVARCHAR(80)  NULL,
    fecha_resuelta DATE          NULL,
    solucion       NVARCHAR(300) NULL,
    registrado_por NVARCHAR(50)  NULL,
    registrado_el  DATETIME      NOT NULL CONSTRAINT DF_mant_fallas_registro DEFAULT (GETDATE()),
    CONSTRAINT CK_mant_fallas_resuelta CHECK (fecha_resuelta IS NULL OR fecha_resuelta >= fecha)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_mant_fallas_fecha' AND object_id = OBJECT_ID('dbo.mant_fallas'))
    CREATE INDEX IX_mant_fallas_fecha ON dbo.mant_fallas (fecha DESC, id DESC);
GO

-- Mantenimiento preventivo: cada fecha es un renglón (una tarea que se repite son varios).
IF OBJECT_ID('dbo.mant_preventivo') IS NULL
CREATE TABLE dbo.mant_preventivo (
    id              INT IDENTITY(1,1) PRIMARY KEY,
    categoria       NVARCHAR(20)  NOT NULL
        CONSTRAINT CK_mant_preventivo_categoria CHECK (categoria IN (N'Aula', N'Taller', N'Baño', N'Aire acondicionado', N'Otro')),
    lugar           NVARCHAR(80)  NOT NULL,
    tarea           NVARCHAR(150) NOT NULL,
    fecha           DATE          NOT NULL,
    estado          NVARCHAR(12)  NOT NULL CONSTRAINT DF_mant_preventivo_estado DEFAULT (N'Programado')
        CONSTRAINT CK_mant_preventivo_estado CHECK (estado IN (N'Programado', N'Realizado', N'Cancelado')),
    responsable     NVARCHAR(80)  NULL,
    fecha_realizado DATE          NULL,
    observaciones   NVARCHAR(300) NULL,
    registrado_por  NVARCHAR(50)  NULL,
    registrado_el   DATETIME      NOT NULL CONSTRAINT DF_mant_preventivo_registro DEFAULT (GETDATE())
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_mant_preventivo_fecha' AND object_id = OBJECT_ID('dbo.mant_preventivo'))
    CREATE INDEX IX_mant_preventivo_fecha ON dbo.mant_preventivo (fecha);
GO

-- Verificación: deben salir las 5 tablas.
SELECT name AS tabla FROM sys.tables
WHERE name IN ('vinc_practicas', 'de_becas', 'de_seguimiento', 'mant_fallas', 'mant_preventivo')
ORDER BY name;
GO
