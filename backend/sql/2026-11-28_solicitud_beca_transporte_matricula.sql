/*
  Captura la solicitud del beneficio de transporte por matrícula/año lectivo.
  La información anterior queda intacta y se conserva aunque el beneficio se
  desmarque posteriormente.
*/
IF COL_LENGTH(N'dbo.MatriculaDetalle', N'SolicitaBecaTransporte') IS NULL
  ALTER TABLE dbo.MatriculaDetalle ADD SolicitaBecaTransporte BIT NULL;
GO

IF OBJECT_ID(N'dbo.MatriculaSolicitudTransporte', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.MatriculaSolicitudTransporte
  (
    MatriculaId INT NOT NULL CONSTRAINT PK_MatriculaSolicitudTransporte PRIMARY KEY,
    NacionalidadEncargado NVARCHAR(100) NOT NULL,
    GeneroEncargado NVARCHAR(20) NOT NULL,
    ProvinciaCodigo INT NOT NULL,
    Provincia NVARCHAR(80) NOT NULL,
    CantonCodigo INT NOT NULL,
    Canton NVARCHAR(100) NOT NULL,
    DistritoCodigo INT NOT NULL,
    Distrito NVARCHAR(100) NOT NULL,
    Poblado NVARCHAR(150) NULL,
    DistanciaKm DECIMAL(8,2) NOT NULL,
    TransportePublicoAdecuado BIT NOT NULL,
    CentroEducativoMasCercano BIT NOT NULL,
    EspecialidadTecnica BIT NOT NULL,
    EspecialidadTecnicaNombre NVARCHAR(150) NULL,
    MediosTransporteJson NVARCHAR(1000) NOT NULL,
    CostoDiario DECIMAL(12,2) NOT NULL,
    CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_MatriculaSolicitudTransporte_CreatedAt DEFAULT (SYSDATETIME()),
    UpdatedAt DATETIME2 NULL,
    CONSTRAINT FK_MatriculaSolicitudTransporte_Matricula FOREIGN KEY (MatriculaId)
      REFERENCES dbo.Matricula(MatriculaId),
    CONSTRAINT CK_MatriculaSolicitudTransporte_Genero CHECK (GeneroEncargado IN (N'Masculino', N'Femenino')),
    CONSTRAINT CK_MatriculaSolicitudTransporte_Distancia CHECK (DistanciaKm >= 0),
    CONSTRAINT CK_MatriculaSolicitudTransporte_Costo CHECK (CostoDiario >= 0)
  );
END;
GO
