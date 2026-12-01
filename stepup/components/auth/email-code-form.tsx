"use client";

import { useGuardedActionState } from "@/lib/actions/use-guarded-action-state";
import { verifyEmailCodeAction, type EmailCodeFormState } from "@/lib/auth/actions";
import { FormErrorBox } from "@/components/auth/form-boxes";
import { Button } from "@/components/ui/button";
import { TextInput } from "@/components/ui/field";

const INITIAL_STATE: EmailCodeFormState = {};

/**
 * Código del correo — alternativa al enlace para recuperación y
 * para alta. Ningún escáner del correo puede "abrirlo" de antemano, y como no
 * usa PKCE sirve desde cualquier dispositivo. El correo viaja en un campo
 * oculto; nunca se muestra el código ni se guarda en ningún lado.
 */
export function EmailCodeForm({ flow, email }: { flow: "recovery" | "signup"; email: string }) {
  const [state, formAction] = useGuardedActionState(verifyEmailCodeAction, INITIAL_STATE);
  const help =
    flow === "recovery"
      ? "¿El enlace no funciona, venció o lo abriste en otro dispositivo? Ingresá el código del mismo correo."
      : "¿El enlace no funciona o lo abriste en otro dispositivo? Ingresá el código del mismo correo para activar tu cuenta.";

  return (
    <form action={formAction} className="flex w-full flex-col gap-3 text-left" aria-label="Ingresar el código del correo">
      <p className="text-center text-[13.5px] text-textMuted">{help}</p>
      <input type="hidden" name="flow" value={flow} />
      <input type="hidden" name="email" value={email} />
      <TextInput
        name="code"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]{6}|[0-9]{8}"
        maxLength={8}
        required
        placeholder="12345678"
        aria-label="Código del correo"
        className="text-center font-display text-2xl font-semibold tracking-[0.4em]"
      />
      {state.error && <FormErrorBox message={state.error} />}
      <Button type="submit" variant="secondary" block>
        Usar el código
      </Button>
    </form>
  );
}
