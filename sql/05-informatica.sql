-- Paso 5: tabla de alumnos de los cursos de Word, Excel y PowerPoint (Informática).
-- Ejecútalo en SSMS como sa. Si lo corres otra vez no pasa nada.
-- El rol "informatica" ya lo permite CK_usuarios_rol (paso 1; en bases anteriores, paso 11).
USE ConalepPagos;
GO

-- Un renglón por alumno inscrito en un curso. concluyo y pago son los botones «No / Sí» de la pantalla.
-- correo y contrasena son los que usa el alumno en el curso; la contraseña se guarda sin cifrar para
-- poder consultarla en pantalla (no sirve para entrar a esta app).
IF OBJECT_ID('curso_registros') IS NULL
CREATE TABLE curso_registros (
    id INT IDENTITY(1,1) PRIMARY KEY,
    curso NVARCHAR(20) NOT NULL
        CHECK (curso IN ('Word', 'Excel', 'PowerPoint')),
    fecha DATE NOT NULL DEFAULT GETDATE(),
    nombres NVARCHAR(80) NOT NULL,
    apellidos NVARCHAR(80) NOT NULL,
    correo NVARCHAR(120) NULL,
    contrasena NVARCHAR(100) NULL,
    semestre TINYINT NULL CHECK (semestre BETWEEN 1 AND 6),
    concluyo BIT NOT NULL DEFAULT 0,
    pago BIT NOT NULL DEFAULT 0
);
GO
