/* Distinguishes disabled setup from finalized academic years and periods. */
IF COL_LENGTH('dbo.AnioLectivo', 'Estado') IS NULL
  ALTER TABLE dbo.AnioLectivo ADD Estado NVARCHAR(12) NULL;
GO

UPDATE dbo.AnioLectivo
SET Estado = CASE WHEN Activo = 1 THEN N'Activo' ELSE N'Inactivo' END
WHERE Estado IS NULL;
GO

ALTER TABLE dbo.AnioLectivo ALTER COLUMN Estado NVARCHAR(12) NOT NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_AnioLectivo_Estado')
  ALTER TABLE dbo.AnioLectivo ADD CONSTRAINT CK_AnioLectivo_Estado CHECK (Estado IN (N'Activo', N'Inactivo', N'Cerrado'));
GO

IF NOT EXISTS (SELECT 1 FROM sys.default_constraints WHERE parent_object_id = OBJECT_ID('dbo.AnioLectivo') AND name = 'DF_AnioLectivo_Estado')
  ALTER TABLE dbo.AnioLectivo ADD CONSTRAINT DF_AnioLectivo_Estado DEFAULT (N'Inactivo') FOR Estado;
GO

IF COL_LENGTH('dbo.Periodo', 'Estado') IS NULL
  ALTER TABLE dbo.Periodo ADD Estado NVARCHAR(12) NULL;
GO

UPDATE dbo.Periodo
SET Estado = CASE WHEN Activo = 1 THEN N'Activo' ELSE N'Inactivo' END
WHERE Estado IS NULL;
GO

ALTER TABLE dbo.Periodo ALTER COLUMN Estado NVARCHAR(12) NOT NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_Periodo_Estado')
  ALTER TABLE dbo.Periodo ADD CONSTRAINT CK_Periodo_Estado CHECK (Estado IN (N'Activo', N'Inactivo', N'Cerrado'));
GO

IF NOT EXISTS (SELECT 1 FROM sys.default_constraints WHERE parent_object_id = OBJECT_ID('dbo.Periodo') AND name = 'DF_Periodo_Estado')
  ALTER TABLE dbo.Periodo ADD CONSTRAINT DF_Periodo_Estado DEFAULT (N'Inactivo') FOR Estado;
GO

IF COL_LENGTH('dbo.Periodo', 'EstadoAntesCierre') IS NULL
  ALTER TABLE dbo.Periodo ADD EstadoAntesCierre NVARCHAR(12) NULL;
GO

IF COL_LENGTH('dbo.AnioLectivo', 'MatriculaAnticipadaHabilitada') IS NULL
  ALTER TABLE dbo.AnioLectivo ADD MatriculaAnticipadaHabilitada BIT NOT NULL CONSTRAINT DF_AnioLectivo_MatriculaAnticipada DEFAULT (0);
GO

IF COL_LENGTH('dbo.AnioLectivo', 'FechaInicioMatriculaAnticipada') IS NULL
  ALTER TABLE dbo.AnioLectivo ADD FechaInicioMatriculaAnticipada DATE NULL;
GO

IF COL_LENGTH('dbo.AnioLectivo', 'FechaFinMatriculaAnticipada') IS NULL
  ALTER TABLE dbo.AnioLectivo ADD FechaFinMatriculaAnticipada DATE NULL;
GO

IF OBJECT_ID('dbo.MatriculaAnticipada', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.MatriculaAnticipada (
    MatriculaAnticipadaId INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    InstitucionId INT NOT NULL,
    EstudianteId INT NOT NULL,
    AnioLectivoId INT NOT NULL,
    Grado NVARCHAR(50) NULL,
    Seccion NVARCHAR(50) NULL,
    FechaMatricula DATE NOT NULL CONSTRAINT DF_MatriculaAnticipada_Fecha DEFAULT (CONVERT(date, GETDATE())),
    Observacion NVARCHAR(500) NULL,
    Estado NVARCHAR(16) NOT NULL CONSTRAINT DF_MatriculaAnticipada_Estado DEFAULT (N'PENDIENTE'),
    MatriculaId INT NULL,
    CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_MatriculaAnticipada_CreatedAt DEFAULT (SYSDATETIME()),
    UpdatedAt DATETIME2 NULL,
    CONSTRAINT FK_MatriculaAnticipada_Institucion FOREIGN KEY (InstitucionId) REFERENCES dbo.Institucion(InstitucionId),
    CONSTRAINT FK_MatriculaAnticipada_Estudiante FOREIGN KEY (EstudianteId) REFERENCES dbo.Estudiante(EstudianteId),
    CONSTRAINT FK_MatriculaAnticipada_Anio FOREIGN KEY (AnioLectivoId) REFERENCES dbo.AnioLectivo(AnioLectivoId),
    CONSTRAINT FK_MatriculaAnticipada_Matricula FOREIGN KEY (MatriculaId) REFERENCES dbo.Matricula(MatriculaId),
    CONSTRAINT CK_MatriculaAnticipada_Estado CHECK (Estado IN (N'PENDIENTE', N'COMPLETADA', N'ANULADA'))
  );
END;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_MatriculaAnticipada_EstudianteAnio' AND object_id = OBJECT_ID('dbo.MatriculaAnticipada'))
  CREATE UNIQUE INDEX UX_MatriculaAnticipada_EstudianteAnio ON dbo.MatriculaAnticipada(EstudianteId, AnioLectivoId) WHERE Estado <> N'ANULADA';
GO
