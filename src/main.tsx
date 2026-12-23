import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";
import "./ux.css";
import "./gk.css";
import "./phone.css";
import { applyDisplayPrefs } from "./displayPrefs";
import { applyPhoneClass } from "./phone";

applyDisplayPrefs();
applyPhoneClass();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
