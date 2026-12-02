import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useId, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

/**
 * Finishes a sign-in the server has already started. The approval page often cannot load here, so
 * its address is pasted back instead.
 */
export function McpServerSignInDialog({
  environmentId,
  id,
  name,
  authorizationUrl,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly id: string;
  readonly name: string;
  readonly authorizationUrl: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const complete = useAtomCommand(serverEnvironment.mcpServerSignInComplete, {
    reportFailure: false,
  });
  const [callbackUrl, setCallbackUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const finish = async () => {
    const callback = callbackUrl.trim();
    if (callback === "" || busy) return;
    setBusy(true);
    setError(null);
    const result = await complete({ environmentId, input: { id, callbackUrl: callback } });
    if (result._tag === "Failure") {
      setBusy(false);
      setError(formatEnvironmentQueryError(result.cause));
      return;
    }
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt("Sign in to {name}", { name })}</DialogTitle>
          <DialogDescription>
            <T>
              After approving, your browser opens a page on 127.0.0.1 that may not load. Copy that
              page's address and paste it here.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void finish();
            }}
          >
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => void ensureLocalApi().shell.openExternal(authorizationUrl)}
              >
                <ExternalLinkIcon aria-hidden />
                <T>Open sign-in page</T>
              </Button>
            </div>
            <label className="grid gap-1.5 text-sm">
              <T>Address of the page your browser opened</T>
              <Input
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                value={callbackUrl}
                maxLength={16_384}
                disabled={busy}
                onChange={(event) => {
                  setCallbackUrl(event.currentTarget.value);
                  setError(null);
                }}
              />
            </label>
            {error === null ? null : (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            )}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={busy || callbackUrl.trim() === ""}>
            <T>Finish sign-in</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
