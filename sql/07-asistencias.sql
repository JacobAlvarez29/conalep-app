-- Asistencias escolares: materias con horario, días sin clase y pase de lista por profesor
-- Ejecuta este script UNA sola vez en SSMS (como sa) y COMPLETO: Ctrl+A y luego F5,
-- sin seleccionar solo una parte. Si lo corres otra vez no pasa nada: solo crea lo que falta.
USE ConalepPagos;
GO

-- 1) Rol "profesor" para las cuentas de usuarios.
--    Se conserva la lista de roles que ya tiene tu restricción CK_usuarios_rol y solo se agrega "profesor".
DECLARE @def NVARCHAR(MAX), @sql NVARCHAR(MAX);

SELECT @def = cc.[definition]
FROM sys.check_constraints AS cc
WHERE cc.name = 'CK_usuarios_rol' AND cc.parent_object_id = OBJECT_ID('dbo.usuarios');

IF @def IS NULL
    PRINT 'AVISO: usuarios no tiene la restricción CK_usuarios_rol; el rol profesor ya es válido.';
ELSE IF @def LIKE N'%''profesor''%'
    PRINT 'CK_usuarios_rol ya permite el rol profesor.';
ELSE
BEGIN
    BEGIN TRY
        BEGIN TRAN;
        ALTER TABLE dbo.usuarios DROP CONSTRAINT CK_usuarios_rol;
        SET @sql = N'ALTER TABLE dbo.usuarios WITH CHECK ADD CONSTRAINT CK_usuarios_rol CHECK ('
                 + @def + N' OR [rol] = N''profesor'')';
        EXEC (@sql);
        COMMIT;
        PRINT 'CK_usuarios_rol ahora permite el rol profesor.';
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK;
        THROW;
    END CATCH
END
GO

-- 2) Materias: cada una pertenece a un grupo y tiene un profesor asignado (una cuenta con rol profesor).
--    Los alumnos de la materia son los de su grupo (tabla alumnos).
IF OBJECT_ID('dbo.materias', 'U') IS NULL
CREATE TABLE dbo.materias (
    id             INT IDENTITY(1,1) NOT NULL,
    nombre         NVARCHAR(100) NOT NULL,
    grupo          NVARCHAR(10)  NOT NULL,                  -- mismo tipo que alumnos.grupo
    profesor_id    INT           NULL,                      -- NULL = todavía sin profesor asignado
    fecha_inicio   DATE          NOT NULL CONSTRAINT DF_materias_inicio   DEFAULT (CONVERT(date, GETDATE())),
    activa         BIT           NOT NULL CONSTRAINT DF_materias_activa   DEFAULT (1),
    fecha_registro DATETIME      NOT NULL CONSTRAINT DF_materias_registro DEFAULT (GETDATE()),
    CONSTRAINT PK_materias PRIMARY KEY (id),
    CONSTRAINT UQ_materias_nombre_grupo UNIQUE (nombre, grupo),
    CONSTRAINT FK_materias_profesor FOREIGN KEY (profesor_id) REFERENCES dbo.usuarios (id)
);
GO

-- 3) Horarios: un renglón por día de la semana de cada materia (1 = lunes ... 7 = domingo).
IF OBJECT_ID('dbo.horarios', 'U') IS NULL
CREATE TABLE dbo.horarios (
    id          INT IDENTITY(1,1) NOT NULL,
    materia_id  INT        NOT NULL,
    dia_semana  TINYINT    NOT NULL CONSTRAINT CK_horarios_dia   CHECK (dia_semana BETWEEN 1 AND 7),
    hora_inicio TIME(0)    NOT NULL,
    hora_fin    TIME(0)    NOT NULL,
    CONSTRAINT PK_horarios PRIMARY KEY (id),
    CONSTRAINT CK_horarios_horas CHECK (hora_fin > hora_inicio),
    CONSTRAINT UQ_horarios_materia_dia UNIQUE (materia_id, dia_semana),
    CONSTRAINT FK_horarios_materia FOREIGN KEY (materia_id) REFERENCES dbo.materias (id) ON DELETE CASCADE
);
GO

-- 4) Días sin clase (festivos, suspensiones, vacaciones): en esas fechas no se pasa lista.
IF OBJECT_ID('dbo.dias_sin_clase', 'U') IS NULL
CREATE TABLE dbo.dias_sin_clase (
    id     INT IDENTITY(1,1) NOT NULL,
    fecha  DATE          NOT NULL,
    motivo NVARCHAR(120) NOT NULL,
    CONSTRAINT PK_dias_sin_clase PRIMARY KEY (id),
    CONSTRAINT UQ_dias_sin_clase_fecha UNIQUE (fecha)
);
GO

-- 5) Sesiones: un pase de lista = una materia en una fecha. El UNIQUE impide dos pases para la misma materia y fecha.
IF OBJECT_ID('dbo.lista_sesiones', 'U') IS NULL
CREATE TABLE dbo.lista_sesiones (
    id             INT IDENTITY(1,1) NOT NULL,
    materia_id     INT      NOT NULL,
    fecha          DATE     NOT NULL,
    registrado_por INT      NULL,                           -- usuario que guardó el pase de lista
    fecha_registro DATETIME NOT NULL CONSTRAINT DF_sesiones_registro DEFAULT (GETDATE()),
    CONSTRAINT PK_lista_sesiones PRIMARY KEY (id),
    CONSTRAINT UQ_sesiones_materia_fecha UNIQUE (materia_id, fecha),
    CONSTRAINT FK_sesiones_materia FOREIGN KEY (materia_id) REFERENCES dbo.materias (id),
    CONSTRAINT FK_sesiones_usuario FOREIGN KEY (registrado_por) REFERENCES dbo.usuarios (id)
);
GO

-- 6) Asistencias: el estado de cada alumno en cada sesión (un solo registro por alumno y sesión).
IF OBJECT_ID('dbo.lista_asistencias', 'U') IS NULL
CREATE TABLE dbo.lista_asistencias (
    id        INT IDENTITY(1,1) NOT NULL,
    sesion_id INT           NOT NULL,
    matricula NVARCHAR(15)  NOT NULL,                       -- mismo tipo que alumnos.matricula
    estado    NVARCHAR(20)  NOT NULL CONSTRAINT CK_lista_estado
                  CHECK (estado IN ('Presente', 'Retardo', 'Falta', 'Justificado')),
    CONSTRAINT PK_lista_asistencias PRIMARY KEY (id),
    CONSTRAINT UQ_asistencias_sesion_alumno UNIQUE (sesion_id, matricula),
    CONSTRAINT FK_asistencias_sesion FOREIGN KEY (sesion_id) REFERENCES dbo.lista_sesiones (id) ON DELETE CASCADE,
    CONSTRAINT FK_asistencias_alumno FOREIGN KEY (matricula) REFERENCES dbo.alumnos (matricula)
);
GO

-- 7) Verificación: deben salir 5 tablas y la restricción de roles debe incluir 'profesor'.
SELECT t.name AS tabla,
       (SELECT COUNT(*) FROM sys.columns c WHERE c.object_id = t.object_id) AS columnas
FROM sys.tables t
WHERE t.name IN ('materias', 'horarios', 'dias_sin_clase', 'lista_sesiones', 'lista_asistencias')
ORDER BY t.name;

SELECT name, [definition]
FROM sys.check_constraints
WHERE name = 'CK_usuarios_rol';
GO