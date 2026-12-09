-- Bitácora de pagos: guarda quién creó o cambió cada pago, cuándo, y qué datos tenía antes y después.
-- Ejecuta este script UNA sola vez en SSMS (como sa) y COMPLETO: Ctrl+A y luego F5,
-- sin seleccionar solo una parte. Si lo corres otra vez no pasa nada: solo crea lo que falta.
-- Hazlo ANTES de usar la versión nueva de server.js: sin esta tabla no se pueden guardar pagos.
USE ConalepPagos;
GO

-- 1) Tabla de la bitácora: un renglón por cada vez que se crea o se cambia un pago.
IF OBJECT_ID('dbo.bitacora_pagos', 'U') IS NULL
CREATE TABLE dbo.bitacora_pagos (
    id          INT IDENTITY(1,1) NOT NULL,
    fecha_hora  DATETIME      NOT NULL CONSTRAINT DF_bitacora_pagos_fecha DEFAULT (GETDATE()),   -- cuándo
    tipo_pago   NVARCHAR(10)  NOT NULL CONSTRAINT CK_bitacora_pagos_tipo
                    CHECK (tipo_pago IN ('alumnos', 'plantel')),            -- alumnos = pagos_alumnos · plantel = gastos_plantel
    pago_id     INT           NOT NULL,                                      -- id del pago en su tabla
    accion      NVARCHAR(15)  NOT NULL CONSTRAINT CK_bitacora_pagos_accion
                    CHECK (accion IN ('creacion', 'modificacion')),
    usuario_id  INT           NULL,                                          -- quién (id de la cuenta)
    usuario     NVARCHAR(50)  NOT NULL,                                      -- quién (nombre de usuario en ese momento)
    referencia  NVARCHAR(200) NOT NULL,                                      -- "matrícula o área · concepto", para buscar
    antes       NVARCHAR(MAX) NULL,                                          -- datos anteriores en JSON (NULL al crear)
    despues     NVARCHAR(MAX) NOT NULL,                                      -- datos que quedaron guardados, en JSON
    CONSTRAINT PK_bitacora_pagos PRIMARY KEY (id)
    -- Sin llave foránea hacia usuarios a propósito: la bitácora se conserva aunque se borre o se cambie una cuenta.
);
GO

-- 2) Índices: el historial de un pago y la lista por fecha.
IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE name = 'IX_bitacora_pagos_pago' AND object_id = OBJECT_ID('dbo.bitacora_pagos'))
    CREATE INDEX IX_bitacora_pagos_pago ON dbo.bitacora_pagos (tipo_pago, pago_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE name = 'IX_bitacora_pagos_fecha' AND object_id = OBJECT_ID('dbo.bitacora_pagos'))
    CREATE INDEX IX_bitacora_pagos_fecha ON dbo.bitacora_pagos (fecha_hora);
GO

-- 3) La aplicación solo puede AGREGAR y CONSULTAR la bitácora: no puede modificar ni borrar renglones ya guardados.
--    (DENY pesa más que el permiso de escritura que ya tiene por db_datawriter.)
IF EXISTS (SELECT 1 FROM sys.database_principals WHERE name = 'app_conalep')
    DENY UPDATE, DELETE ON dbo.bitacora_pagos TO app_conalep;
GO

-- 4) Verificación: debe salir la tabla bitacora_pagos con 10 columnas y, abajo, el DENY de UPDATE y DELETE para app_conalep.
SELECT t.name AS tabla,
       (SELECT COUNT(*) FROM sys.columns c WHERE c.object_id = t.object_id) AS columnas
FROM sys.tables t
WHERE t.name = 'bitacora_pagos';

SELECT pr.name AS usuario, dp.permission_name AS permiso, dp.state_desc AS estado
FROM sys.database_permissions dp
JOIN sys.database_principals pr ON pr.principal_id = dp.grantee_principal_id
WHERE dp.major_id = OBJECT_ID('dbo.bitacora_pagos');
GO