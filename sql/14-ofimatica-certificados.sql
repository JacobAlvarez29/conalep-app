-- Paso 14: agenda de los cursos de Ofimática y certificados de los alumnos (Informática).
--   · curso_sesiones: las sesiones programadas de cada curso (Word, Excel, PowerPoint): fecha, horario, tema, lugar
--     y si se dio, sigue programada o se canceló.
--   · curso_certificados: el certificado de un alumno de curso_registros (uno por alumno y curso): fecha, folio
--     y cuándo se le entregó. Solo se registra a quien ya concluyó y pagó el curso (lo comprueba el servidor).
-- Ejecútalo en SSMS como sa y COMPLETO: Ctrl+A y luego F5. Si lo corres otra vez no pasa nada: solo crea lo que falta.
-- Mientras no se ejecute, la app funciona igual; las pantallas de Ofimática y Certificados piden correr este script.
-- Nota: una versión anterior creaba una tabla «certificados» con otro formato; la app no la usa ni la toca.
USE ConalepPagos;
GO

-- Agenda: un renglón por sesión. registrado_por y registrado_el dicen quién la capturó y cuándo.
IF OBJECT_ID('dbo.curso_sesiones') IS NULL
CREATE TABLE dbo.curso_sesiones (
    id             INT IDENTITY(1,1) PRIMARY KEY,
    curso          NVARCHAR(20)  NOT NULL
        CONSTRAINT CK_curso_sesiones_curso CHECK (curso IN ('Word', 'Excel', 'PowerPoint')),
    fecha          DATE          NOT NULL,
    hora_inicio    TIME(0)       NOT NULL,
    hora_fin       TIME(0)       NOT NULL,
    tema           NVARCHAR(150) NOT NULL,
    lugar          NVARCHAR(60)  NULL,
    estado         NVARCHAR(12)  NOT NULL CONSTRAINT DF_curso_sesiones_estado DEFAULT ('Programada')
        CONSTRAINT CK_curso_sesiones_estado CHECK (estado IN ('Programada', 'Realizada', 'Cancelada')),
    observaciones  NVARCHAR(300) NULL,
    registrado_por NVARCHAR(50)  NULL,
    registrado_el  DATETIME      NOT NULL CONSTRAINT DF_curso_sesiones_registro DEFAULT (GETDATE()),
    CONSTRAINT CK_curso_sesiones_horas CHECK (hora_fin > hora_inicio)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_curso_sesiones_fecha' AND object_id = OBJECT_ID('dbo.curso_sesiones'))
    CREATE INDEX IX_curso_sesiones_fecha ON dbo.curso_sesiones (fecha, hora_inicio);
GO

-- Certificados: registro_id apunta al alumno del curso (curso_registros), así que de ahí salen su
-- nombre y el curso. entregado_el queda vacío mientras no lo haya recogido.
IF OBJECT_ID('dbo.curso_certificados') IS NULL
CREATE TABLE dbo.curso_certificados (
    id             INT IDENTITY(1,1) PRIMARY KEY,
    registro_id    INT           NOT NULL
        CONSTRAINT FK_curso_certificados_registro REFERENCES dbo.curso_registros (id),
    fecha          DATE          NOT NULL,
    folio          NVARCHAR(40)  NULL,
    entregado_el   DATE          NULL,
    observaciones  NVARCHAR(300) NULL,
    registrado_por NVARCHAR(50)  NULL,
    registrado_el  DATETIME      NOT NULL CONSTRAINT DF_curso_certificados_registro DEFAULT (GETDATE())
);
GO
-- Un certificado por alumno de curso, y un folio no se repite (los que no tienen folio no cuentan).
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_curso_certificados_registro' AND object_id = OBJECT_ID('dbo.curso_certificados'))
    CREATE UNIQUE INDEX UX_curso_certificados_registro ON dbo.curso_certificados (registro_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_curso_certificados_folio' AND object_id = OBJECT_ID('dbo.curso_certificados'))
    CREATE UNIQUE INDEX UX_curso_certificados_folio ON dbo.curso_certificados (folio) WHERE folio IS NOT NULL;
GO

-- Verificación: deben salir las 2 tablas.
SELECT name AS tabla FROM sys.tables WHERE name IN ('curso_sesiones', 'curso_certificados') ORDER BY name;
GO
