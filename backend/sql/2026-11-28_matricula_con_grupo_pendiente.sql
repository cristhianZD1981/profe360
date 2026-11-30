/* Allow a normal early enrollment to exist before its group is assigned. */
IF OBJECT_ID('dbo.Matricula', 'U') IS NULL
  THROW 51002, 'No existe dbo.Matricula.', 1;
GO

IF COL_LENGTH('dbo.Matricula', 'GrupoId') IS NULL
  THROW 51003, 'No existe dbo.Matricula.GrupoId.', 1;
GO

IF EXISTS (
  SELECT 1 FROM sys.key_constraints
  WHERE parent_object_id = OBJECT_ID('dbo.Matricula')
    AND name = 'UQ_Matricula'
)
  ALTER TABLE dbo.Matricula DROP CONSTRAINT UQ_Matricula;
GO

IF EXISTS (
  SELECT 1 FROM sys.foreign_keys
  WHERE parent_object_id = OBJECT_ID('dbo.Matricula')
    AND name = 'FK_Matricula_Grupo'
)
  ALTER TABLE dbo.Matricula DROP CONSTRAINT FK_Matricula_Grupo;
GO

IF EXISTS (
  SELECT 1 FROM sys.columns
  WHERE object_id = OBJECT_ID('dbo.Matricula')
    AND name = 'GrupoId'
    AND is_nullable = 0
)
  ALTER TABLE dbo.Matricula ALTER COLUMN GrupoId INT NULL;
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.key_constraints
  WHERE parent_object_id = OBJECT_ID('dbo.Matricula')
    AND name = 'UQ_Matricula'
)
  ALTER TABLE dbo.Matricula
    ADD CONSTRAINT UQ_Matricula UNIQUE (EstudianteId, GrupoId, AnioLectivoId);
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.foreign_keys
  WHERE parent_object_id = OBJECT_ID('dbo.Matricula')
    AND name = 'FK_Matricula_Grupo'
)
  ALTER TABLE dbo.Matricula
    ADD CONSTRAINT FK_Matricula_Grupo FOREIGN KEY (GrupoId) REFERENCES dbo.Grupo(GrupoId);
GO
