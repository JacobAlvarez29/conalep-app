-- Paso 15: índices para que las listas, las búsquedas y la situación de pagos sigan rápidas cuando haya muchos registros.
-- No cambia ni borra datos y la app funciona igual sin ellos (solo más lenta con muchos años de registros).
-- Ejecútalo en SSMS como sa y COMPLETO: Ctrl+A y luego F5. Si lo corres otra vez no pasa nada: solo crea los que falten.
-- Conviene correrlo fuera del horario de uso: en tablas grandes crear un índice tarda unos segundos.
USE ConalepPagos;
GO

-- Pagos de alumnos: la situación de cada alumno (pagos pendientes por matrícula) y la lista, de la más reciente a la más antigua.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_pagos_alumnos_matricula' AND object_id = OBJECT_ID('dbo.pagos_alumnos'))
    CREATE INDEX IX_pagos_alumnos_matricula ON dbo.pagos_alumnos (matricula, estado);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_pagos_alumnos_fecha' AND object_id = OBJECT_ID('dbo.pagos_alumnos'))
    CREATE INDEX IX_pagos_alumnos_fecha ON dbo.pagos_alumnos (fecha DESC, id DESC);
GO

-- Gastos del plantel: la lista, de la más reciente a la más antigua.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_gastos_plantel_fecha' AND object_id = OBJECT_ID('dbo.gastos_plantel'))
    CREATE INDEX IX_gastos_plantel_fecha ON dbo.gastos_plantel (fecha DESC, id DESC);
GO

-- Alumnos: la lista de un grupo (pase de lista, grupos y filtros).
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_alumnos_grupo' AND object_id = OBJECT_ID('dbo.alumnos'))
    CREATE INDEX IX_alumnos_grupo ON dbo.alumnos (grupo, nombre);
GO

-- Pases de lista: la consulta por fechas y el historial de un alumno.
IF OBJECT_ID('dbo.lista_sesiones') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_lista_sesiones_fecha' AND object_id = OBJECT_ID('dbo.lista_sesiones'))
    CREATE INDEX IX_lista_sesiones_fecha ON dbo.lista_sesiones (fecha);
GO
IF OBJECT_ID('dbo.lista_asistencias') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_lista_asistencias_matricula' AND object_id = OBJECT_ID('dbo.lista_asistencias'))
    CREATE INDEX IX_lista_asistencias_matricula ON dbo.lista_asistencias (matricula);
GO

-- Actividades de cada área: la lista de un área, de la más reciente a la más antigua.
IF OBJECT_ID('dbo.actividades_area') IS NOT NULL AND COL_LENGTH('dbo.actividades_area', 'area') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_actividades_area_area_dia' AND object_id = OBJECT_ID('dbo.actividades_area'))
    CREATE INDEX IX_actividades_area_area_dia ON dbo.actividades_area (area, dia DESC);
GO

-- Promoción y cursos de Informática: las listas, de la más reciente a la más antigua.
IF OBJECT_ID('dbo.promocion_actividades') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_promocion_actividades_fecha' AND object_id = OBJECT_ID('dbo.promocion_actividades'))
    CREATE INDEX IX_promocion_actividades_fecha ON dbo.promocion_actividades (fecha DESC, id DESC);
GO
IF OBJECT_ID('dbo.curso_registros') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_curso_registros_curso_fecha' AND object_id = OBJECT_ID('dbo.curso_registros'))
    CREATE INDEX IX_curso_registros_curso_fecha ON dbo.curso_registros (curso, fecha DESC);
GO

-- Verificación: deben salir los 9 índices.
SELECT OBJECT_NAME(object_id) AS tabla, name AS indice
FROM sys.indexes
WHERE name IN ('IX_pagos_alumnos_matricula', 'IX_pagos_alumnos_fecha', 'IX_gastos_plantel_fecha', 'IX_alumnos_grupo',
               'IX_lista_sesiones_fecha', 'IX_lista_asistencias_matricula', 'IX_actividades_area_area_dia',
               'IX_promocion_actividades_fecha', 'IX_curso_registros_curso_fecha')
ORDER BY tabla, indice;
GO
