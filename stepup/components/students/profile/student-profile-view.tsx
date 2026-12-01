import type { ReactNode } from "react";
import {ReplacementNotices} from "@/components/registro/replacement-notices";
import { PAGE_WIDTH } from "@/components/ui/page-header";
import type { StudentRecord } from "@/lib/repositories/students-mapping";
import type { StatusHistoryRecord, LevelHistoryRecord, PriceHistoryRecord } from "@/lib/repositories/student-history-mapping";
import type { LessonRegistrationRecord } from "@/lib/repositories/lesson-registrations";
import type { LessonRegistrationEvaluationRecord } from "@/lib/repositories/lesson-registrations-mapping";
import type { PendingHomeworkTask } from "@/lib/lessons/homework";
import type { AttendanceStatus } from "@/lib/lessons/attendance";
import type { PaymentAllocationRecord, PaymentChargeRecord, PaymentRecord } from "@/lib/repositories/payments";
import type { ReportRecordSummary } from "@/lib/repositories/reports-mapping";
import type { ProfileClassStats, StudentNextClass } from "@/lib/students/profile-overview";
import { ChangeStatusForm } from "@/components/students/change-status-form";
import { DeleteStudentButton } from "@/components/students/delete-student-button";
import { StudentProfileHeader } from "@/components/students/profile/profile-header";
import { ProfileTabsNav, type ProfileTabKey } from "@/components/students/profile/profile-tabs-nav";
import { ResumenTabContent } from "@/components/students/profile/resumen-tab";
import { InformacionTabContent } from "@/components/students/profile/informacion-tab";
import { ClasesTabContent } from "@/components/students/profile/clases-tab";
import { PunctualitySection } from "@/components/students/profile/punctuality-section";
import { buildStudentPunctuality } from "@/lib/live-class/punctuality";
import { todayInArgentina } from "@/lib/format/date-format";
import { TareasTabContent } from "@/components/students/profile/tareas-tab";
import { ProgresoTabContent } from "@/components/students/profile/progreso-tab";
import { LevelAchievementCard } from "@/components/students/profile/level-achievement-card";
import { CobrosTabContent } from "@/components/students/profile/cobros-tab";
import { resolveStudentBillingPlan, type StudentBillingPlan } from "@/lib/payments/billing-plan";
import type { OriginIncidentView } from "@/lib/repositories/origin-incidents-mapping";
import { ReportesTabContent } from "@/components/students/profile/reportes-tab";
import type { RateBasisAlert } from "@/lib/repositories/payments";

export interface StudentProfileData {
  statusHistory: StatusHistoryRecord[];
  levelHistory: LevelHistoryRecord[];
  priceHistory: PriceHistoryRecord[];
  registrations: LessonRegistrationRecord[];
  attendanceByRegistrationId: Record<string, AttendanceStatus>;
  pendingTasks: PendingHomeworkTask[];
  evaluationEntries: { registration: LessonRegistrationRecord; evaluation: LessonRegistrationEvaluationRecord }[];
  charges: PaymentChargeRecord[];
  payments: PaymentRecord[];
  allocations: PaymentAllocationRecord[];
  /** Incidencias heredadas del traslado, por clase registrada y por cobro (vacío si no hay). */
  registrationIncidents?: Record<string, OriginIncidentView[]>;
  chargeIncidents?: Record<string, OriginIncidentView[]>;
  /** Clases de este alumno cuyo importe depende de si es por hora o fijo (base SIN DEFINIR); vacío si no hay nada que preguntar. */
  rateBasisAlerts?: RateBasisAlert[];
  monthsWithClasses: string[];
  reportHistory: ReportRecordSummary[];
  stats: ProfileClassStats;
  nextClass: StudentNextClass;
  totalCollected: number;
  todayDateKey: string;
}

/**
 * Perfil del alumno (presentación): encabezado y pestañas, y debajo el contenido de la pestaña activa (`children`). La página resuelve SÓLO al
 * alumno y pone el contenido de la pestaña en su propio límite de carga (`<Suspense key={tab}>` + `ProfileTabBody`): el encabezado y las pestañas
 * quedan fijos y el cuerpo entra cuando llega, también al cambiar de pestaña. Las tareas de fondo (generar mensualidades, limpiar PDFs) las
 * dispara la página, no la vista.
 */
export function StudentProfileView({ student, tab, children, fromPayments = false }: { student: StudentRecord; tab: ProfileTabKey; children: ReactNode; fromPayments?: boolean }) {
  return (
    <div className={PAGE_WIDTH.medium}>
      <StudentProfileHeader student={student} fromPayments={fromPayments} />

      <div data-tf-static="" className="mt-6">
        <ProfileTabsNav studentId={student.id} active={tab} fromPayments={fromPayments} />
      </div>

      <ReplacementNotices studentId={student.id} />
      <div data-tf-static="" className="mt-5">{children}</div>
    </div>
  );
}

/** Contenido de una pestaña (presentación pura): lo dibuja `ProfileTabBody` cuando ya cargó los datos de ESA pestaña. */
export function StudentProfileTabContent({ student, tab, data }: { student: StudentRecord; tab: ProfileTabKey; data: StudentProfileData }) {
  return (
    <>
      {tab === "resumen" && (
        <div className="flex flex-col gap-6">
          <ResumenTabContent student={student} stats={data.stats} nextClass={data.nextClass} pendingTasks={data.pendingTasks} totalCollected={data.totalCollected} />
          <div id="cambiar-estado" className="scroll-mt-24">
            <ChangeStatusForm studentId={student.id} currentStatus={student.status} monthlyPlan={resolveStudentBillingPlan({ billingPlan: student.billingPlan as StudentBillingPlan | null, billingType: student.billingType, price: student.price }).type === "monthly"} />
            <DeleteStudentButton studentId={student.id} />
          </div>
        </div>
      )}
      {tab === "clases" && (
        <div className="flex flex-col gap-4">
          <PunctualitySection summary={buildStudentPunctuality(data.registrations, todayInArgentina())} />
          <ClasesTabContent registrations={data.registrations} attendanceByRegistrationId={data.attendanceByRegistrationId} incidentsByRegistrationId={data.registrationIncidents} />
        </div>
      )}
      {tab === "progreso" && <div className="flex flex-col gap-4"><LevelAchievementCard studentId={student.id} levels={student.levels} history={data.levelHistory} dateJoined={student.dateJoined} today={data.todayDateKey} /><ProgresoTabContent entries={data.evaluationEntries} /></div>}
      {tab === "tareas" && <TareasTabContent tasks={data.pendingTasks} />}
      {tab === "cobros" && (
        <CobrosTabContent studentId={student.id} studentName={student.name} billingPlan={resolveStudentBillingPlan({ billingPlan: student.billingPlan as StudentBillingPlan | null, billingType: student.billingType, price: student.price })} charges={data.charges} payments={data.payments} allocations={data.allocations} chargeIncidents={data.chargeIncidents} rateBasisAlerts={data.rateBasisAlerts} todayDateKey={data.todayDateKey} />
      )}
      {tab === "reportes" && (
        <ReportesTabContent studentId={student.id} studentName={student.name} monthsWithClasses={data.monthsWithClasses} initialHistory={data.reportHistory} />
      )}
      {tab === "informacion" && (
        <InformacionTabContent
          student={student}
          statusHistory={data.statusHistory}
          levelHistory={data.levelHistory}
          priceHistory={data.priceHistory}
          stats={data.stats}
          totalCollected={data.totalCollected}
        />
      )}
    </>
  );
}
