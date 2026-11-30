/* Guarda cada horario de cuido generado para poder descargar de nuevo el mismo Excel. */
IF OBJECT_ID(N'dbo.HorarioCuidoGeneracion', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.HorarioCuidoGeneracion (
        HorarioCuidoGeneracionId INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        InstitucionId INT NOT NULL,
        AnioLectivoId INT NOT NULL,
        CreadoPorUsuarioId INT NOT NULL,
        PeriodoResumen NVARCHAR(500) NOT NULL,
        PruebaResumen NVARCHAR(100) NOT NULL,
        FechaPruebaResumen NVARCHAR(2000) NOT NULL,
        TotalLineas INT NOT NULL,
        NombreArchivo NVARCHAR(260) NOT NULL,
        ArchivoExcel VARBINARY(MAX) NOT NULL,
        DatosJson NVARCHAR(MAX) NULL,
        CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_HorarioCuidoGeneracion_CreatedAt DEFAULT (SYSDATETIME()),
        CONSTRAINT FK_HorarioCuidoGeneracion_Institucion FOREIGN KEY (InstitucionId) REFERENCES dbo.Institucion(InstitucionId),
        CONSTRAINT FK_HorarioCuidoGeneracion_Anio FOREIGN KEY (AnioLectivoId) REFERENCES dbo.AnioLectivo(AnioLectivoId),
        CONSTRAINT FK_HorarioCuidoGeneracion_Usuario FOREIGN KEY (CreadoPorUsuarioId) REFERENCES dbo.Usuario(UsuarioId),
        CONSTRAINT CK_HorarioCuidoGeneracion_TotalLineas CHECK (TotalLineas > 0)
    );
END;
GO

IF COL_LENGTH(N'dbo.HorarioCuidoGeneracion', N'DatosJson') IS NULL
    ALTER TABLE dbo.HorarioCuidoGeneracion ADD DatosJson NVARCHAR(MAX) NULL;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE object_id = OBJECT_ID(N'dbo.HorarioCuidoGeneracion')
      AND name = N'IX_HorarioCuidoGeneracion_Institucion_CreatedAt'
)
BEGIN
    CREATE INDEX IX_HorarioCuidoGeneracion_Institucion_CreatedAt
        ON dbo.HorarioCuidoGeneracion(InstitucionId, CreatedAt DESC);
END;
GO
