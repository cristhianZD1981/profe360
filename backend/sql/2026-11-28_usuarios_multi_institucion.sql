/*
  Adds institution-scoped memberships and roles while preserving the existing
  Usuario identity, credentials, and legacy UsuarioRol records.
  Run this migration before deploying the multi-institution login changes.
*/

IF OBJECT_ID(N'dbo.UsuarioInstitucion', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.UsuarioInstitucion (
    UsuarioInstitucionId INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_UsuarioInstitucion PRIMARY KEY,
    UsuarioId INT NOT NULL,
    InstitucionId INT NOT NULL,
    SedeId INT NULL,
    Activo BIT NOT NULL CONSTRAINT DF_UsuarioInstitucion_Activo DEFAULT (1),
    CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_UsuarioInstitucion_CreatedAt DEFAULT (SYSDATETIME()),
    UpdatedAt DATETIME2 NULL,
    CONSTRAINT UQ_UsuarioInstitucion_Usuario_Institucion UNIQUE (UsuarioId, InstitucionId),
    CONSTRAINT FK_UsuarioInstitucion_Usuario FOREIGN KEY (UsuarioId) REFERENCES dbo.Usuario(UsuarioId),
    CONSTRAINT FK_UsuarioInstitucion_Institucion FOREIGN KEY (InstitucionId) REFERENCES dbo.Institucion(InstitucionId),
    CONSTRAINT FK_UsuarioInstitucion_Sede FOREIGN KEY (SedeId) REFERENCES dbo.Sede(SedeId)
  );
END;
GO

IF OBJECT_ID(N'dbo.UsuarioInstitucionRol', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.UsuarioInstitucionRol (
    UsuarioInstitucionRolId INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_UsuarioInstitucionRol PRIMARY KEY,
    UsuarioInstitucionId INT NOT NULL,
    RolId INT NOT NULL,
    FechaAsignacion DATETIME2 NOT NULL CONSTRAINT DF_UsuarioInstitucionRol_Fecha DEFAULT (SYSDATETIME()),
    Activo BIT NOT NULL CONSTRAINT DF_UsuarioInstitucionRol_Activo DEFAULT (1),
    CONSTRAINT UQ_UsuarioInstitucionRol UNIQUE (UsuarioInstitucionId, RolId),
    CONSTRAINT FK_UsuarioInstitucionRol_UsuarioInstitucion FOREIGN KEY (UsuarioInstitucionId) REFERENCES dbo.UsuarioInstitucion(UsuarioInstitucionId),
    CONSTRAINT FK_UsuarioInstitucionRol_Rol FOREIGN KEY (RolId) REFERENCES dbo.Rol(RolId)
  );
END;
GO

IF COL_LENGTH(N'dbo.UsuarioInstitucion', N'Cargo') IS NULL
  ALTER TABLE dbo.UsuarioInstitucion ADD Cargo NVARCHAR(100) NULL;
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = N'IX_UsuarioInstitucion_Institucion_Activo'
    AND object_id = OBJECT_ID(N'dbo.UsuarioInstitucion')
)
  CREATE INDEX IX_UsuarioInstitucion_Institucion_Activo
    ON dbo.UsuarioInstitucion(InstitucionId, Activo, UsuarioId);
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = N'IX_UsuarioInstitucionRol_UsuarioInstitucion_Activo'
    AND object_id = OBJECT_ID(N'dbo.UsuarioInstitucionRol')
)
  CREATE INDEX IX_UsuarioInstitucionRol_UsuarioInstitucion_Activo
    ON dbo.UsuarioInstitucionRol(UsuarioInstitucionId, Activo, RolId);
GO

/* Preserve every current institution assignment as an active membership. */
INSERT INTO dbo.UsuarioInstitucion (UsuarioId, InstitucionId, SedeId, Activo)
SELECT u.UsuarioId, u.InstitucionId, u.SedeId, u.Activo
FROM dbo.Usuario u
WHERE u.InstitucionId IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM dbo.UsuarioInstitucion ui
    WHERE ui.UsuarioId = u.UsuarioId
      AND ui.InstitucionId = u.InstitucionId
  );
GO

UPDATE ui
SET Cargo = u.Cargo
FROM dbo.UsuarioInstitucion ui
INNER JOIN dbo.Usuario u ON u.UsuarioId = ui.UsuarioId
WHERE ui.Cargo IS NULL AND u.Cargo IS NOT NULL;
GO

/* Copy existing non-global roles to the user's current institution only. */
INSERT INTO dbo.UsuarioInstitucionRol (UsuarioInstitucionId, RolId, Activo)
SELECT ui.UsuarioInstitucionId, ur.RolId, ur.Activo
FROM dbo.UsuarioInstitucion ui
INNER JOIN dbo.UsuarioRol ur
  ON ur.UsuarioId = ui.UsuarioId
INNER JOIN dbo.Rol r
  ON r.RolId = ur.RolId
WHERE ur.Activo = 1
  AND r.Nombre <> N'SUPER_ADMIN'
  AND NOT EXISTS (
    SELECT 1
    FROM dbo.UsuarioInstitucionRol uir
    WHERE uir.UsuarioInstitucionId = ui.UsuarioInstitucionId
      AND uir.RolId = ur.RolId
  );
GO

/* Diagnostic: active accounts should have an active center and at least one
   active institutional role, unless they are global SUPER_ADMIN accounts. */
SELECT
  u.UsuarioId,
  u.Correo,
  u.Nombre,
  u.PrimerApellido,
  u.InstitucionId AS InstitucionAnterior
FROM dbo.Usuario u
WHERE u.Activo = 1
  AND NOT EXISTS (
    SELECT 1
    FROM dbo.UsuarioInstitucion ui
    INNER JOIN dbo.Institucion i ON i.InstitucionId = ui.InstitucionId AND i.Activo = 1
    INNER JOIN dbo.UsuarioInstitucionRol uir ON uir.UsuarioInstitucionId = ui.UsuarioInstitucionId AND uir.Activo = 1
    INNER JOIN dbo.Rol r ON r.RolId = uir.RolId AND r.Activo = 1
    WHERE ui.UsuarioId = u.UsuarioId AND ui.Activo = 1
  )
  AND NOT EXISTS (
    SELECT 1
    FROM dbo.UsuarioRol ur
    INNER JOIN dbo.Rol r ON r.RolId = ur.RolId
    WHERE ur.UsuarioId = u.UsuarioId AND ur.Activo = 1 AND r.Nombre = N'SUPER_ADMIN'
  )
ORDER BY u.UsuarioId;
GO
