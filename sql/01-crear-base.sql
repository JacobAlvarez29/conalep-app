-- Paso 1: crea la base ConalepPagos y las tablas de usuarios, alumnos y pagos.
-- Solo para una instalación nueva: falla si la base ya existe (en ese caso sáltate este paso).
-- Ejecútalo en SSMS como sa y COMPLETO: Ctrl+A y luego F5.
CREATE DATABASE ConalepPagos;
GO
USE ConalepPagos;
GO

CREATE TABLE usuarios (
    id INT IDENTITY(1,1) PRIMARY KEY,
    usuario NVARCHAR(50) NOT NULL UNIQUE,
    contrasena_hash NVARCHAR(200) NOT NULL,
    rol NVARCHAR(30) NOT NULL DEFAULT 'admin',
    -- Los 12 roles que ofrece la pantalla «Usuarios» (lista ROLES de server.js).
    CONSTRAINT CK_usuarios_rol CHECK (rol IN (
        'admin', 'promocion', 'informatica', 'profesor',
        'mantenimiento', 'servicios_escolares', 'desarrollo_estudiante', 'vinculacion',
        'formacion_tecnica', 'cajas', 'tutorias', 'deporte_cultura'))
);

CREATE TABLE alumnos (
    matricula NVARCHAR(15) PRIMARY KEY,
    nombre NVARCHAR(120) NOT NULL,
    grupo NVARCHAR(10) NOT NULL,
    situacion NVARCHAR(20) NOT NULL DEFAULT 'Al corriente'
        CHECK (situacion IN ('Al corriente', 'Convenio', 'Adeudo'))
);

CREATE TABLE pagos_alumnos (
    id INT IDENTITY(1,1) PRIMARY KEY,
    matricula NVARCHAR(15) NOT NULL REFERENCES alumnos(matricula),
    concepto NVARCHAR(100) NOT NULL,
    monto DECIMAL(10,2) NOT NULL,
    fecha DATE NOT NULL DEFAULT GETDATE(),
    estado NVARCHAR(15) NOT NULL DEFAULT 'Pendiente'
        CHECK (estado IN ('Pagado', 'Pendiente'))
);

CREATE TABLE gastos_plantel (
    id INT IDENTITY(1,1) PRIMARY KEY,
    area NVARCHAR(60) NOT NULL,
    concepto NVARCHAR(100) NOT NULL,
    monto DECIMAL(10,2) NOT NULL,
    fecha DATE NOT NULL DEFAULT GETDATE(),
    estado NVARCHAR(15) NOT NULL DEFAULT 'Pendiente'
        CHECK (estado IN ('Pagado', 'Pendiente'))
);
GO
