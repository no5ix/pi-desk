import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "@/hooks/useI18n";
import { ComposerPlusMenu } from "@/components/ComposerPlusMenu.tsx";

function Fixture() {
  const menuRef = useRef(null);
  const [open, setOpen] = useState(true);
  return (
    <I18nProvider>
      <div style={{ padding: 120, height: 600 }}>
        <ComposerPlusMenu
          menuRef={menuRef} open={open}
          onOpenChange={(update) => setOpen(update)}
          onAttach={() => {}} attachLabel="Add files" isCompacting={false}
          model={{ options: [{ provider: "p", modelId: "m", name: "Model One" }], value: { provider: "p", modelId: "m" }, onPick: () => {}, label: "Model One", emptyLabel: "None" }}
          reasoning={{ resolvedLevel: "medium", isAuto: false, onPick: () => {}, label: "medium" }}
          tools={{ current: "configured", onPick: () => {}, label: "Settings default" }}
          sendLater={{ label: "Send Later", at: null, onAtChange: () => {}, onOpen: () => {} }}
        />
      </div>
    </I18nProvider>
  );
}
createRoot(document.getElementById("root")).render(<Fixture />);
