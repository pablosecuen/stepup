import { isSupabaseConfigured } from "@/lib/auth/config";
import { AuthNotConfigured } from "@/components/auth/auth-not-configured";
import { requireAuthenticatedDbContext } from "@/lib/db/server-context";
import { listOpenChargeBalances, listRateBasisAlerts } from "@/lib/repositories/payments";
import type { RateBasisDecisionItem } from "@/components/payments/rate-basis-decision";
import { ChargeGenerationTrigger } from "@/components/payments/charge-generation-trigger";
import { CollectionsErrorView, CollectionsView } from "@/components/payments/collections-view";
import { listStudents } from "@/lib/repositories/students";
import { buildCollectionsCenterEntriesFromBalances, type CollectionsCenterEntry } from "@/lib/payments/collections-center";
import { localDateKeyInTimeZone } from "@/lib/payments/dates";

export const dynamic = "force-dynamic";
export const metadata = { title: "Cobros · TeacherFlow" };

export default async function CobrosPage() {
  if (!isSupabaseConfigured()) {
    return <AuthNotConfigured inShell />;
  }

  let entries: CollectionsCenterEntry[];
  let rateBasisPrompts: Array<{ studentId: string; studentName: string; items: RateBasisDecisionItem[] }> = [];
  try {
    const ctx = await requireAuthenticatedDbContext();
    const todayDateKey = localDateKeyInTimeZone(new Date());
    // R2: esta página SÓLO LEE. La generación de mensualidades/cuotas del período (idempotente) la dispara
    // `ChargeGenerationTrigger` con una Server Action (POST) después de mostrar la pantalla — un GET nunca escribe.
    // Sólo los cargos con saldo pendiente (calculados en la base), no toda la historia de cargos/asignaciones/pagos.
    const [balances, students] = await Promise.all([listOpenChargeBalances(ctx), listStudents(ctx)]);
    entries = buildCollectionsCenterEntriesFromBalances({ balances, students, todayDateKey });
    // Sólo lectura: alumnos «sin definir» con clases que no duraron una hora. Si no se puede leer, Cobros sigue igual (la pregunta también aparece al abrir «Registrar pago»).
    const alerts = await listRateBasisAlerts(ctx).catch(() => []);
    const nameById = new Map(students.map((student) => [student.id, student.name]));
    const byStudent = new Map<string, RateBasisDecisionItem[]>();
    for (const alert of alerts) byStudent.set(alert.studentId, [...(byStudent.get(alert.studentId) ?? []), alert]);
    rateBasisPrompts = [...byStudent].map(([studentId, items]) => ({ studentId, studentName: nameById.get(studentId) ?? "Alumno", items }));
  } catch {
    return <CollectionsErrorView />;
  }

  return (
    <>
      <ChargeGenerationTrigger />
      <CollectionsView entries={entries} rateBasisPrompts={rateBasisPrompts} />
    </>
  );
}
