"use client";

import { useId, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { runAction } from "@/lib/runAction";
import { LABEL_WORDS, type LabelKind } from "@/lib/labelKinds";
import { addLabel } from "./actions";

/** The last line of each list: type a name, Enter, and type the next. */
export default function AddLabelForm({ workspaceId, kind, example }: { workspaceId: string; kind: LabelKind; example: string }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const word = LABEL_WORDS[kind].one;

  function submit() {
    if (pending) return;
    if (!name.trim()) {
      setError("Give it a name.");
      input.current?.focus();
      return;
    }
    setError(null);
    start(async () => {
      const r = await runAction(() => addLabel(workspaceId, { kind, name }), { quiet: true });
      if (!r.ok) setError(r.error);
      else {
        toast.success(`Added ${name.trim()}`);
        setName("");
      }
      input.current?.focus();
    });
  }

  return (
    <form
      className="flex flex-col gap-1.5 px-4 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="flex gap-2">
        <Input
          ref={input}
          value={name}
          maxLength={60}
          placeholder={example}
          aria-label={`New ${word}`}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? id : undefined}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
        <Button type="submit" variant="outline">
          {pending && <Spinner />}
          {pending ? "Adding…" : `Add ${word}`}
        </Button>
      </div>
      {error && <FieldError id={id}>{error}</FieldError>}
    </form>
  );
}
