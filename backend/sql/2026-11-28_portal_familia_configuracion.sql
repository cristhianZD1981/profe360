/* Configuración institucional del portal de estudiante/familia.
   El acceso queda deshabilitado al crear la configuración. */
IF OBJECT_ID(N'dbo.ConfiguracionPortalFamilia', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.ConfiguracionPortalFamilia (
    InstitucionId INT NOT NULL CONSTRAINT PK_ConfiguracionPortalFamilia PRIMARY KEY,
    AccesoHabilitado BIT NOT NULL CONSTRAINT DF_PortalFamilia_Acceso DEFAULT (0),
    MostrarDatosEstudiante BIT NOT NULL CONSTRAINT DF_PortalFamilia_DatosEstudiante DEFAULT (1),
    MostrarHorario BIT NOT NULL CONSTRAINT DF_PortalFamilia_Horario DEFAULT (1),
    MostrarCalificaciones BIT NOT NULL CONSTRAINT DF_PortalFamilia_Calificaciones DEFAULT (1),
    MostrarPeriodo1 BIT NOT NULL CONSTRAINT DF_PortalFamilia_Periodo1 DEFAULT (1),
    MostrarPeriodo2 BIT NOT NULL CONSTRAINT DF_PortalFamilia_Periodo2 DEFAULT (1),
    MostrarRubricaExamen BIT NOT NULL CONSTRAINT DF_PortalFamilia_Examen DEFAULT (1),
    MostrarRubricaTareas BIT NOT NULL CONSTRAINT DF_PortalFamilia_Tareas DEFAULT (0),
    MostrarRubricaCotidiano BIT NOT NULL CONSTRAINT DF_PortalFamilia_Cotidiano DEFAULT (0),
    MostrarRubricaOtros BIT NOT NULL CONSTRAINT DF_PortalFamilia_Otros DEFAULT (0),
    MostrarBoletas BIT NOT NULL CONSTRAINT DF_PortalFamilia_Boletas DEFAULT (1),
    MostrarAusencias BIT NOT NULL CONSTRAINT DF_PortalFamilia_Ausencias DEFAULT (1),
    MostrarMensajes BIT NOT NULL CONSTRAINT DF_PortalFamilia_Mensajes DEFAULT (1),
    ActualizadoPorUsuarioId INT NULL,
    UpdatedAt DATETIME2 NULL,
    CONSTRAINT FK_ConfiguracionPortalFamilia_Institucion
      FOREIGN KEY (InstitucionId) REFERENCES dbo.Institucion(InstitucionId),
    CONSTRAINT FK_ConfiguracionPortalFamilia_Usuario
      FOREIGN KEY (ActualizadoPorUsuarioId) REFERENCES dbo.Usuario(UsuarioId)
  );
END;
GO

IF COL_LENGTH(N'dbo.ConfiguracionPortalFamilia', N'MostrarDatosEstudiante') IS NULL
  ALTER TABLE dbo.ConfiguracionPortalFamilia ADD MostrarDatosEstudiante BIT NOT NULL
    CONSTRAINT DF_PortalFamilia_DatosEstudiante DEFAULT (1) WITH VALUES;
GO

IF COL_LENGTH(N'dbo.ConfiguracionPortalFamilia', N'MostrarPeriodo1') IS NULL
  ALTER TABLE dbo.ConfiguracionPortalFamilia ADD MostrarPeriodo1 BIT NOT NULL
    CONSTRAINT DF_PortalFamilia_Periodo1 DEFAULT (1) WITH VALUES;
GO

IF COL_LENGTH(N'dbo.ConfiguracionPortalFamilia', N'MostrarPeriodo2') IS NULL
  ALTER TABLE dbo.ConfiguracionPortalFamilia ADD MostrarPeriodo2 BIT NOT NULL
    CONSTRAINT DF_PortalFamilia_Periodo2 DEFAULT (1) WITH VALUES;
GO
