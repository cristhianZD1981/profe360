/* Add enrollment type and specialty to early enrollment records. Safe to rerun. */
IF OBJECT_ID('dbo.MatriculaAnticipada', 'U') IS NULL
  THROW 51000, 'Debe aplicarse primero 2026-11-28_estados_cierre_anio_periodo.sql.', 1;
GO

IF COL_LENGTH('dbo.MatriculaAnticipada', 'TipoMatricula') IS NULL
  ALTER TABLE dbo.MatriculaAnticipada ADD TipoMatricula NVARCHAR(120) NULL;
GO

IF COL_LENGTH('dbo.MatriculaAnticipada', 'Especialidad') IS NULL
  ALTER TABLE dbo.MatriculaAnticipada ADD Especialidad NVARCHAR(120) NULL;
GO

/* These catalog values are required for automatic enrollment defaults. */
IF OBJECT_ID('dbo.TipoEstudiante', 'U') IS NULL
  THROW 51001, 'No existe dbo.TipoEstudiante para configurar los tipos de matrícula.', 1;
GO

UPDATE dbo.TipoEstudiante
SET Activo = 1
WHERE UPPER(LTRIM(RTRIM(Descripcion))) IN (N'REGULAR', N'NUEVO INGRESO');
GO

INSERT INTO dbo.TipoEstudiante (InstitucionId, Descripcion, Activo, CreatedAt)
SELECT i.InstitucionId, seed.Descripcion, 1, SYSDATETIME()
FROM dbo.Institucion i
CROSS JOIN (VALUES (N'Regular'), (N'Nuevo Ingreso')) seed(Descripcion)
WHERE NOT EXISTS (
  SELECT 1
  FROM dbo.TipoEstudiante te
  WHERE te.InstitucionId = i.InstitucionId
    AND UPPER(LTRIM(RTRIM(te.Descripcion))) = UPPER(seed.Descripcion)
);
GO
