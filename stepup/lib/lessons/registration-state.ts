/** La base rechaza el guardado de borradores después de finalizar. No se reabre ni se cambia la asistencia: se ofrece la edición atómica. */
export const REGISTRATION_FINALIZED_MESSAGE = 'El registro ya está finalizado. Tus cambios siguen acá: usá «Guardar cambios» para guardarlos.';
export function isFinalizedRegistrationWriteError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { message?: unknown; code?: unknown };
  return (value.code == null || value.code === '22023' || value.code === 'P0001') && typeof value.message === 'string' && /^Este registro ya está finalizado\b/.test(value.message);
}
