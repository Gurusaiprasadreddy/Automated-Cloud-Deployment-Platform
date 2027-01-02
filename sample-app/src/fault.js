/**
 * A fault to demonstrate automatic rollback. Change it, commit and push; then set it back to 'none'.
 * It only acts on AWS, so the version passes every check before its release, like many real mistakes.
 *
 *   'none'       works
 *   'unhealthy'  the health check fails: visitors must never get this version
 *   'crash'      works at first, and exits 30 seconds after the first visitor arrives
 */
export const FAULT = 'unhealthy';
