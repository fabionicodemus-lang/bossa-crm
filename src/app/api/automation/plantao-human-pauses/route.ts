import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { recoverAiFailures } from '@/lib/whatsapp/aiFailureRecovery';
import { recoverPlantaoHumanPauses } from '@/lib/whatsapp/plantaoPauseRecovery';

export const runtime = 'nodejs';
export const maxDuration = 120;

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Não autorizado.' }, { status: 401 });
  }
  const admin = createAdminClient();
  // Independentes: a falha de uma recuperação não pode impedir a outra.
  const [pauses, failures] = await Promise.allSettled([recoverPlantaoHumanPauses(admin), recoverAiFailures(admin)]);
  if (failures.status === 'rejected') console.error('[ai failure recovery]', failures.reason);
  if (pauses.status === 'rejected') throw pauses.reason;
  return NextResponse.json({ ok: true, ...pauses.value, ai_failures: failures.status === 'fulfilled' ? failures.value : null });
}
