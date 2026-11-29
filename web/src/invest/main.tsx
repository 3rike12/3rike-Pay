import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import InvestPage from "./InvestPage";
import "@/styles/pay.css";
import "@/styles/invest.css";

// The link the bot sends is /invest/<reference>.
const reference = decodeURIComponent(window.location.pathname.split("/").filter(Boolean)[1] || "");

createRoot(document.getElementById("invest-root")!).render(
  <StrictMode>
    <InvestPage reference={reference} />
  </StrictMode>
);
