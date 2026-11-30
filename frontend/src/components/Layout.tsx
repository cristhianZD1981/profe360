import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../context/auth";
import api from "../lib/http";
import FloatingAssistant from "./FloatingAssistant";

type MenuItem = {
  label: string;
  path: string;
  allowedRoles?: string[];
};

const ADMINISTRATIVO_ROLES = [
  "SUPER_ADMIN",
  "ADMIN_INSTITUCIONAL",
  "ADMINISTRATIVO"
];

const SUPER_ADMIN_ROLES = ["SUPER_ADMIN"];

const GESTION_PROFE_ROLES = [
  "SUPER_ADMIN",
  "PROFESOR",
  "PROFESOR_GUIA"
];

const REPORTE_CERTIFICACIONES_ROLES = [
  "SUPER_ADMIN",
  "ADMIN_INSTITUCIONAL",
  "ADMINISTRATIVO",
  "PROFESOR_GUIA"
];

const PARAMETRIZACIONES_ROLES = ["SUPER_ADMIN"];

const items: MenuItem[] = [
  { label: "Dashboard", path: "/" },
  { label: "Portal del estudiante", path: "/portal-familia", allowedRoles: ["PADRE_FAMILIA"] },
  {
    label: "Instituciones",
    path: "/instituciones",
    allowedRoles: ["SUPER_ADMIN", "ADMIN_INSTITUCIONAL", "ADMINISTRATIVO"]
  },
  {
    label: "Administrativo",
    path: "/administrativo",
    allowedRoles: ADMINISTRATIVO_ROLES
  },
  {
    label: "Usuarios",
    path: "/usuarios",
    allowedRoles: ADMINISTRATIVO_ROLES
  },
  {
    label: "Portal familia",
    path: "/portal-familia-configuracion",
    allowedRoles: ADMINISTRATIVO_ROLES
  },
  { label: "Estudiantes", path: "/estudiantes", allowedRoles: SUPER_ADMIN_ROLES },
  {
    label: "Estudiantes + Matrícula",
    path: "/estudiantes-matricula",
    allowedRoles: ADMINISTRATIVO_ROLES
  },
  {
    label: "Matrícula",
    path: "/matricula",
    allowedRoles: SUPER_ADMIN_ROLES
  },
  {
    label: "Gestión del Profe",
    path: "/gestion-profe",
    allowedRoles: GESTION_PROFE_ROLES
  },
  { label: "Estudiante", path: "/estudiante", allowedRoles: ["PROFESOR", "PROFESOR_GUIA"] },
  {
    label: "Grupos de clase",
    path: "/grupos-clase",
    allowedRoles: ADMINISTRATIVO_ROLES
  },
  {
    label: "Parametrizaciones",
    path: "/parametrizaciones",
    allowedRoles: PARAMETRIZACIONES_ROLES
  },
  {
    label: "WhatsApp",
    path: "/super-admin/whatsapp",
    allowedRoles: SUPER_ADMIN_ROLES
  },
  {
    label: "Reporte y Certificaciones",
    path: "/reportes",
    allowedRoles: REPORTE_CERTIFICACIONES_ROLES
  }
];

function normalizeRole(role: string) {
  return role.trim().toUpperCase();
}

function hasAccess(item: MenuItem, roles: string[]) {
  if (!item.allowedRoles?.length) return true;

  const normalizedRoles = roles.map(normalizeRole);
  const allowedRoles = item.allowedRoles.map(normalizeRole);

  return allowedRoles.some((role) => normalizedRoles.includes(role));
}

function getMenuIcon(path: string) {
  const icons: Record<string, string> = {
    "/": "▦",
    "/portal-familia": "♙",
    "/portal-familia-configuracion": "⚙",
    "/instituciones": "▤",
    "/administrativo": "▣",
    "/usuarios": "♙",
    "/estudiantes": "♧",
    "/estudiantes-matricula": "♧",
    "/matricula": "▣",
    "/gestion-profe": "✎",
    "/estudiante": "♟",
    "/grupos-clase": "▦",
    "/parametrizaciones": "⚙",
    "/super-admin/whatsapp": "☎",
    "/reportes": "▥"
  };

  return icons[path] || "•";
}

export default function Layout() {
  const { user, logout, setUser, switchContext } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const adminMenuRef = useRef<HTMLDivElement | null>(null);

  const [showChangePassword, setShowChangePassword] = useState(false);
  const [showAdminMenu, setShowAdminMenu] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [message, setMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [institutionError, setInstitutionError] = useState("");
  const [switchingInstitution, setSwitchingInstitution] = useState(false);
  const [loading, setLoading] = useState(false);
  const [sidebarPinned, setSidebarPinned] = useState(() => {
    try {
      return window.localStorage.getItem("profe360-sidebar-pinned") !== "false";
    } catch {
      return true;
    }
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem("profe360-sidebar-collapsed") === "true";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem("profe360-sidebar-pinned", String(sidebarPinned));
      window.localStorage.setItem("profe360-sidebar-collapsed", String(sidebarCollapsed));
    } catch {
      // Keep the controls usable for the current session when storage is unavailable.
    }
  }, [sidebarPinned, sidebarCollapsed]);

  const institucionNombre =
    user?.institucionNombreComercial ||
    user?.institucionNombre ||
    "Sin institución";

  const roles = useMemo(() => user?.roles || [], [user?.roles]);
  const canSeeAdminMenu = useMemo(
    () => SUPER_ADMIN_ROLES.some((role) => roles.map(normalizeRole).includes(normalizeRole(role))),
    [roles]
  );
  const canAccessGestionProfe = useMemo(
    () => GESTION_PROFE_ROLES.some((role) => roles.map(normalizeRole).includes(normalizeRole(role))),
    [roles]
  );
  const contextos = user?.contextos || [];
  const contextKey = (context: { institucionId: number | null; rolActivo: string }) =>
    `${context.institucionId == null ? "global" : context.institucionId}::${context.rolActivo}`;
  const canSwitchContext = contextos.length > 1;

  async function handleSwitchContext(contextKeySelected: string) {
    const context = contextos.find((item) => contextKey(item) === contextKeySelected);
    if (!context || contextKey(context) === contextKey({ institucionId: user?.institucionId ?? null, rolActivo: user?.rolActivo || user?.roles?.[0] || "" })) return;
    setInstitutionError("");
    setSwitchingInstitution(true);
    try {
      await switchContext(context.institucionId, context.rolActivo);
    } catch (error: any) {
      setInstitutionError(error?.response?.data?.message || error?.message || "No se pudo cambiar el centro y rol");
      setSwitchingInstitution(false);
    }
  }

  useEffect(() => {
    function handlePointerDown(event: MouseEvent) {
      if (!adminMenuRef.current) return;
      if (!adminMenuRef.current.contains(event.target as Node)) {
        setShowAdminMenu(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setShowAdminMenu(false);
      }
    }

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  function renderMenuItem(item: MenuItem) {
    const allowed = hasAccess(item, roles);
    if (!allowed) return null;
    if (item.path === "/" && roles.some((role) => normalizeRole(role) === "PADRE_FAMILIA")) return null;

    const linkClassName = ({ isActive }: { isActive: boolean }) =>
      `menu-link ${isActive ? "active" : ""}`;

    return (
      <div key={item.path} className="menu-item-block">
        <NavLink
          to={item.path}
          className={linkClassName}
          end={item.path === "/"}
          aria-label={item.label}
          title={item.label}
        >
          <span className="menu-link-icon" aria-hidden="true">
            {getMenuIcon(item.path)}
          </span>
          <span className="menu-link-label">{item.label}</span>
        </NavLink>
      </div>
    );
  }

  async function handleChangePassword(e: FormEvent) {
    e.preventDefault();
    setMessage("");
    setErrorMessage("");

    if (!currentPassword || !newPassword || !confirmPassword) {
      setErrorMessage("Debés completar todos los campos");
      return;
    }

    if (newPassword !== confirmPassword) {
      setErrorMessage("La nueva clave y la confirmación deben coincidir");
      return;
    }

    setLoading(true);

    try {
      const response = await api.post("/auth/change-password", {
        currentPassword,
        newPassword
      });

      const data = response.data?.data || response.data;

      if (data?.user) {
        setUser(data.user);
      }

      setMessage("Clave actualizada correctamente");
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");

      setTimeout(() => {
        setShowChangePassword(false);
        setMessage("");
      }, 1200);
    } catch (error: any) {
      setErrorMessage(
        error?.response?.data?.message || "No se pudo cambiar la clave"
      );
    } finally {
      setLoading(false);
    }
  }

  const modalLabelStyle: React.CSSProperties = {
    display: "block",
    color: "#111827",
    fontWeight: 600
  };

  const modalInputStyle: React.CSSProperties = {
    width: "100%",
    marginTop: "6px",
    background: "#ffffff",
    color: "#111827",
    border: "1px solid #d1d5db",
    borderRadius: "12px",
    padding: "12px 14px"
  };

  const adminMenuPanelStyle: React.CSSProperties = {
    position: "absolute",
    top: "calc(100% + 10px)",
    right: 0,
    minWidth: "260px",
    background: "#ffffff",
    border: "1px solid #cbd5e1",
    borderRadius: "16px",
    boxShadow: "0 20px 40px rgba(15, 23, 42, 0.18)",
    padding: "8px",
    display: "grid",
    gap: "6px",
    zIndex: 1100
  };

  const adminMenuItemStyle: React.CSSProperties = {
    width: "100%",
    border: "1px solid transparent",
    borderRadius: "12px",
    padding: "10px 12px",
    background: "#f8fafc",
    color: "#0f172a",
    textAlign: "left",
    cursor: "pointer",
    fontWeight: 700
  };

  return (
    <div className={`shell${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      <aside className="sidebar">
        <div className="brand">
          <img src="/logo.png" alt="Profe360" />
          <div className="brand-copy">
            <h1>Profe360</h1>
            <p>Menos carga, más enseñanza</p>
          </div>
          <button
            className={`sidebar-pin${sidebarPinned ? " is-pinned" : ""}`}
            type="button"
            aria-label={sidebarPinned ? "Desbloquear menú lateral" : "Fijar menú lateral"}
            aria-pressed={sidebarPinned}
            title={sidebarPinned ? "Menú fijo: abre el candado para minimizar" : "Menú libre: puede minimizarse"}
            onClick={() => {
              if (!sidebarPinned && sidebarCollapsed) setSidebarCollapsed(false);
              setSidebarPinned((pinned) => !pinned);
            }}
          >
            {sidebarPinned ? "🔒" : "🔓"}
          </button>
        </div>

        <nav className="menu">
          {items.map((item) => renderMenuItem(item))}
        </nav>
      </aside>

      <button
        className="sidebar-collapse-toggle"
        type="button"
        aria-label={sidebarCollapsed ? "Maximizar menú lateral" : "Minimizar menú lateral"}
        aria-expanded={!sidebarCollapsed}
        title={sidebarCollapsed ? "Maximizar menú lateral" : sidebarPinned ? "Desbloquea el candado para minimizar" : "Minimizar menú lateral"}
        disabled={sidebarPinned && !sidebarCollapsed}
        onClick={() => setSidebarCollapsed((collapsed) => !collapsed)}
      >
        {sidebarCollapsed ? "▶" : "◀"}
      </button>

      <main className="content">
        <header className="topbar">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "12px",
              flexWrap: "wrap"
            }}
          >
            {user?.institucionLogoUrl ? (
              <img
                src={user.institucionLogoUrl}
                alt={institucionNombre}
                style={{
                  width: "48px",
                  height: "48px",
                  objectFit: "contain",
                  borderRadius: "10px",
                  background: "#fff",
                  padding: "4px"
                }}
              />
            ) : null}

            <div style={{ display: "flex", flexDirection: "column" }}>
              <strong>{user?.nombre}</strong>
              <span>{user?.roles?.join(", ")}</span>
              <span style={{ fontSize: "13px", opacity: 0.9 }}>
                {institucionNombre}
              </span>
            </div>
          </div>

          <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", position: "relative" }} ref={adminMenuRef}>
            {canSwitchContext ? (
              <label style={{ display: "grid", gap: "3px", color: "#fff", fontSize: "12px", fontWeight: 700 }}>
                {switchingInstitution ? "Cambiando contexto..." : "Centro educativo y rol"}
                <select
                  value={contextKey({ institucionId: user?.institucionId ?? null, rolActivo: user?.rolActivo || user?.roles?.[0] || "" })}
                  disabled={switchingInstitution}
                  onChange={(event) => void handleSwitchContext(event.target.value)}
                  style={{ minWidth: "210px", borderRadius: "8px", padding: "8px 10px" }}
                >
                  {contextos.map((item) => (
                    <option key={contextKey(item)} value={contextKey(item)}>
                      {item.institucionNombreComercial || item.institucionNombre || (item.rolActivo === "SUPER_ADMIN" ? "Acceso global" : `Centro ${item.institucionId}`)} — {item.rolActivo}
                    </option>
                  ))}
                </select>
                {institutionError ? <span style={{ color: "#fecaca", maxWidth: "220px" }}>{institutionError}</span> : null}
              </label>
            ) : null}
            {canSeeAdminMenu ? (
              <div style={{ position: "relative" }}>
                <button
                  onClick={() => setShowAdminMenu((prev) => !prev)}
                  className="ghost-btn"
                  type="button"
                  aria-expanded={showAdminMenu}
                  aria-haspopup="menu"
                >
                  Admin
                </button>

                {showAdminMenu ? (
                  <div role="menu" aria-label="Menú de administración" style={adminMenuPanelStyle}>
                    <button
                      type="button"
                      role="menuitem"
                      style={adminMenuItemStyle}
                      onClick={() => {
                        setShowAdminMenu(false);
                        navigate("/assistant-admin");
                      }}
                    >
                      Admin asistente
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      style={adminMenuItemStyle}
                      onClick={() => {
                        setShowAdminMenu(false);
                        navigate("/super-admin/secciones");
                      }}
                    >
                      Mantenimiento secciones
                    </button>
                    <button type="button" role="menuitem" style={adminMenuItemStyle} onClick={() => { setShowAdminMenu(false); navigate("/super-admin/catalogos-matricula"); }}>Catálogos de matrícula</button>
                    <button
                      type="button"
                      role="menuitem"
                      style={adminMenuItemStyle}
                      onClick={() => {
                        setShowAdminMenu(false);
                        navigate("/super-admin/consecutivos");
                      }}
                    >
                      Eliminar consecutivos
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      style={adminMenuItemStyle}
                      onClick={() => {
                        setShowAdminMenu(false);
                        navigate("/super-admin/habilidades-planeamiento");
                      }}
                    >
                      Habilidades de Planeamiento
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      style={adminMenuItemStyle}
                      onClick={() => {
                        setShowAdminMenu(false);
                        if (canAccessGestionProfe) navigate("/gestion-profe");
                      }}
                    >
                      Gestión del Profe
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      style={adminMenuItemStyle}
                      onClick={() => {
                        setShowAdminMenu(false);
                        navigate("/parametrizaciones/evaluaciones");
                      }}
                    >
                      Parametrizaciones
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      style={adminMenuItemStyle}
                      onClick={() => {
                        setShowAdminMenu(false);
                        setShowChangePassword(true);
                        setMessage("");
                        setErrorMessage("");
                      }}
                    >
                      Cambiar clave
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      style={{ ...adminMenuItemStyle, background: "#fee2e2", color: "#991b1b" }}
                      onClick={() => {
                        setShowAdminMenu(false);
                        logout();
                      }}
                    >
                      Salir
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
            <button
              onClick={() => {
                setShowChangePassword(true);
                setMessage("");
                setErrorMessage("");
              }}
              className="ghost-btn"
              type="button"
            >
              Cambiar clave
            </button>

            <button onClick={logout} className="ghost-btn" type="button">
              Salir
            </button>
          </div>
        </header>

        <Outlet />
        <FloatingAssistant />
      </main>

      {showChangePassword && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.45)",
            display: "grid",
            placeItems: "center",
            zIndex: 1000,
            padding: "16px"
          }}
        >
          <div
            style={{
              width: "100%",
              maxWidth: "460px",
              background: "#ffffff",
              borderRadius: "18px",
              padding: "20px",
              boxShadow: "0 20px 40px rgba(0,0,0,0.18)",
              display: "grid",
              gap: "14px",
              color: "#111827"
            }}
          >
            <div>
              <h3 style={{ margin: 0, color: "#111827" }}>Cambiar clave</h3>
              <p style={{ margin: "6px 0 0", color: "#4b5563" }}>
                Al guardar, el sistema enviará un correo de confirmación a tu cuenta
              </p>
            </div>

            {message ? (
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: "10px",
                  background: "#ecfdf3",
                  color: "#166534",
                  border: "1px solid #bbf7d0"
                }}
              >
                {message}
              </div>
            ) : null}

            {errorMessage ? (
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: "10px",
                  background: "#fef2f2",
                  color: "#991b1b",
                  border: "1px solid #fecaca"
                }}
              >
                {errorMessage}
              </div>
            ) : null}

            <form
              className="form"
              onSubmit={handleChangePassword}
              style={{ gap: "14px" }}
            >
              <label style={modalLabelStyle}>
                Clave actual
                <input
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  style={modalInputStyle}
                />
              </label>

              <label style={modalLabelStyle}>
                Nueva clave
                <input
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  style={modalInputStyle}
                />
              </label>

              <label style={modalLabelStyle}>
                Confirmar nueva clave
                <input
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  style={modalInputStyle}
                />
              </label>

              <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
                <button className="primary-btn" disabled={loading}>
                  {loading ? "Guardando..." : "Guardar"}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setShowChangePassword(false);
                    setCurrentPassword("");
                    setNewPassword("");
                    setConfirmPassword("");
                    setMessage("");
                    setErrorMessage("");
                  }}
                  style={{
                    border: "1px solid #d1d5db",
                    borderRadius: "10px",
                    padding: "10px 14px",
                    background: "#fff",
                    cursor: "pointer",
                    color: "#111827"
                  }}
                >
                  Cancelar
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

