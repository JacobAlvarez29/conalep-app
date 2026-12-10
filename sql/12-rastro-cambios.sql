-- Paso 12: guarda quién y cuándo hizo los cambios que antes no dejaban rastro.
--   · Cursos de Office: quién cambió por última vez «Pagó / No pagó» y «Concluyó / No concluyó», y cuándo.
--   · Pases de lista: quién corrigió por última vez un pase ya guardado, y cuándo.
-- Ejecútalo en SSMS como sa y COMPLETO: Ctrl+A y luego F5. Si lo corres otra vez no pasa nada: solo crea lo que falta.
-- Mientras no se ejecute, la app funciona igual que antes, solo que sin guardar ese rastro.
USE ConalepPagos;
GO

-- Cursos de Office: usuario y momento del último cambio de «Pagó» y de «Concluyó».
IF COL_LENGTH('dbo.curso_registros', 'pago_cambio_por') IS NULL
    ALTER TABLE dbo.curso_registros ADD pago_cambio_por NVARCHAR(50) NULL;
GO
IF COL_LENGTH('dbo.curso_registros', 'pago_cambio_el') IS NULL
    ALTER TABLE dbo.curso_registros ADD pago_cambio_el DATETIME NULL;
GO
IF COL_LENGTH('dbo.curso_registros', 'concluyo_cambio_por') IS NULL
    ALTER TABLE dbo.curso_registros ADD concluyo_cambio_por NVARCHAR(50) NULL;
GO
IF COL_LENGTH('dbo.curso_registros', 'concluyo_cambio_el') IS NULL
    ALTER TABLE dbo.curso_registros ADD concluyo_cambio_el DATETIME NULL;
GO

-- Pases de lista: usuario y momento de la última corrección.
IF COL_LENGTH('dbo.lista_sesiones', 'corregido_por') IS NULL
    ALTER TABLE dbo.lista_sesiones ADD corregido_por NVARCHAR(50) NULL;
GO
IF COL_LENGTH('dbo.lista_sesiones', 'corregido_el') IS NULL
    ALTER TABLE dbo.lista_sesiones ADD corregido_el DATETIME NULL;
GO

-- Verificación: deben salir las 6 columnas.
SELECT OBJECT_NAME(c.object_id) AS tabla, c.name AS columna
FROM sys.columns c
WHERE (c.object_id = OBJECT_ID('dbo.curso_registros')
       AND c.name IN ('pago_cambio_por', 'pago_cambio_el', 'concluyo_cambio_por', 'concluyo_cambio_el'))
   OR (c.object_id = OBJECT_ID('dbo.lista_sesiones') AND c.name IN ('corregido_por', 'corregido_el'))
ORDER BY tabla, columna;
GO
