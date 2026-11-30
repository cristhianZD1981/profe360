/* Guarda la configuración de las líneas para permitir editar/reasignar horarios guardados. */
IF OBJECT_ID(N'dbo.HorarioCuidoGeneracion', N'U') IS NULL
    THROW 51000, 'Primero ejecutá 2026-11-29_horarios_cuido_generaciones.sql.', 1;
GO

IF COL_LENGTH(N'dbo.HorarioCuidoGeneracion', N'DatosJson') IS NULL
    ALTER TABLE dbo.HorarioCuidoGeneracion ADD DatosJson NVARCHAR(MAX) NULL;
GO
