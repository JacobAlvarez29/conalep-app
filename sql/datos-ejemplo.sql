-- Opcional: alumnos, pagos y gastos de ejemplo para probar la app en una base vacía.
-- NO lo ejecutes en la base real del plantel. Córrelo después del paso 03.
USE ConalepPagos;
GO

-- Cuatro alumnos de dos grupos, con distintas situaciones de pago.
INSERT INTO alumnos (matricula, nombre, grupo, situacion) VALUES
('2410001', N'Ana Lucía Ramírez Soto',    '3101', 'Al corriente'),
('2410014', N'Carlos Eduardo Pérez Ruiz', '3101', 'Convenio'),
('2410027', N'María Fernanda López Cruz', '3102', 'Adeudo'),
('2410033', N'José Manuel Torres Vega',   '3102', 'Al corriente');

-- Sus pagos: dos hechos y uno pendiente.
INSERT INTO pagos_alumnos (matricula, concepto, monto, estado) VALUES
('2410001', N'Inscripción', 850, 'Pagado'),
('2410014', N'Convenio (1 de 3)', 400, 'Pagado'),
('2410027', N'Inscripción', 850, 'Pendiente');

-- Algunos gastos del plantel.
INSERT INTO gastos_plantel (area, concepto, monto, estado) VALUES
(N'Cafetería', N'Desayunos', 3200, 'Pagado'),
(N'Servicios', N'Agua', 780, 'Pagado'),
(N'Servicios', N'Luz', 5400, 'Pendiente'),
(N'Servicios', N'Internet', 1250, 'Pagado');
GO
