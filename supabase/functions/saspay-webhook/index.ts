import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-webhook-signature, x-webhook-timestamp, x-webhook-event",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function reportControlCenterPayment(eventType: "subscription_paid" | "payment_failed", payment: any, amount: number, currency: string) {
  const integrationKey = Deno.env.get("CONTROL_CENTER_INTEGRATION_KEY");
  if (!integrationKey) return;
  try {
    const response = await fetch("https://tldccnusxzmtltutzlhe.supabase.co/functions/v1/ingest-events", {
      method: "POST",
      headers: { "Authorization": `Bearer ${integrationKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ events: [{
        event_type: eventType,
        external_user_id: payment?.user_id || null,
        amount: Number.isFinite(amount) && amount >= 0 ? amount : null,
        currency: /^[A-Za-z]{3}$/.test(currency || "") ? currency.toUpperCase() : "XAF",
        metadata: {
          webhook_verified: true,
          provider: "saspay",
          plan_code: typeof payment?.plan_code === "string" ? payment.plan_code : null,
          billing_cycle: typeof payment?.billing_cycle === "string" ? payment.billing_cycle : null
        },
        occurred_at: new Date().toISOString()
      }] }),
      signal: AbortSignal.timeout(2500)
    });
    if (!response.ok) console.warn("CONTROL_CENTER_PAYMENT_TELEMETRY_FAILED", response.status);
  } catch (error) {
    console.warn("CONTROL_CENTER_PAYMENT_TELEMETRY_UNAVAILABLE", error instanceof Error ? error.message : "unknown");
  }
}

async function sign(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  if (req.method !== "POST") return json({ ok: false, error: "Méthode non autorisée" }, 405);

  const secret = Deno.env.get("SASPAY_WEBHOOK_SECRET");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!secret || !supabaseUrl || !serviceRoleKey) {
    console.error("Configuration webhook incomplète");
    return json({ ok: false, error: "Configuration serveur incomplète" }, 500);
  }

  const signature = req.headers.get("x-webhook-signature") ?? "";
  const timestamp = req.headers.get("x-webhook-timestamp") ?? "";
  const headerEvent = req.headers.get("x-webhook-event");
  if (!/^\d{10,}$/.test(timestamp)) return json({ ok: false, error: "Horodatage invalide" }, 401);
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(age) || age > 300) return json({ ok: false, error: "Webhook expiré" }, 401);

  const rawBody = await req.text();
  const supplied = hexToBytes(signature);
  if (!supplied) return json({ ok: false, error: "Signature invalide" }, 401);
  const expected = await sign(secret, `${timestamp}.${rawBody}`);
  if (!constantTimeEqual(supplied, expected)) return json({ ok: false, error: "Signature invalide" }, 401);

  let payload: {
    event?: unknown;
    data?: {
      id?: unknown;
      reference?: unknown;
      status?: unknown;
      type?: unknown;
      amount?: unknown;
      currency?: unknown;
      metadata?: Record<string, unknown>;
    };
  };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ ok: false, error: "JSON invalide" }, 400);
  }

  const eventType = typeof payload.event === "string" ? payload.event : headerEvent;
  const data = payload.data;
  const transactionId = typeof data?.id === "string" ? data.id : "";
  if (!eventType || !transactionId) return json({ ok: false, error: "Événement ou identifiant manquant" }, 400);
  if (headerEvent && headerEvent !== eventType) return json({ ok: false, error: "Type d'événement incohérent" }, 400);

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const idempotencyKey = `${eventType}:${transactionId}`;
  const { error: eventError } = await supabase.from("saspay_webhook_events").upsert(
    { event_id: idempotencyKey, event_type: eventType, payload },
    { onConflict: "event_id", ignoreDuplicates: true },
  );
  if (eventError) {
    console.error("Échec enregistrement événement SasPay:", eventError.message);
    return json({ ok: false, error: "Impossible d'enregistrer l'événement" }, 500);
  }

  // Les événements qui ne concernent pas un paiement entrant ne changent jamais un abonnement.
  if (data?.type !== "PAIEMENT") {
    return json({ ok: true, received: true, ignored: true });
  }

  let { data: localPayment, error: lookupError } = await supabase
    .from("subscription_payments")
    .select("id, status, saspay_payment_id, user_id, plan_code, billing_cycle, amount, currency")
    .eq("saspay_payment_id", transactionId)
    .maybeSingle();

  // Secours si la confirmation arrive avant l'écriture de l'identifiant fournisseur.
  const metadataPaymentId = typeof data?.metadata?.subscription_payment_id === "string"
    ? data.metadata.subscription_payment_id
    : "";
  if (!localPayment && metadataPaymentId) {
    const { data: byMetadata, error: metadataError } = await supabase
      .from("subscription_payments")
      .select("id, status, saspay_payment_id, user_id, plan_code, billing_cycle, amount, currency")
      .eq("id", metadataPaymentId)
      .maybeSingle();
    if (metadataError) lookupError = metadataError;
    else if (byMetadata) {
      const { error: attachError } = await supabase.from("subscription_payments")
        .update({ saspay_payment_id: transactionId })
        .eq("id", byMetadata.id)
        .is("saspay_payment_id", null);
      if (attachError) lookupError = attachError;
      else localPayment = { ...byMetadata, saspay_payment_id: transactionId };
    }
  }
  if (lookupError) {
    console.error("Recherche paiement locale impossible:", lookupError.message);
    return json({ ok: false, error: "Erreur de recherche du paiement" }, 500);
  }
  // Un même compte SasPay peut recevoir d'autres paiements sans rapport avec les abonnements.
  if (!localPayment) {
    await supabase.from("saspay_webhook_events")
      .update({ processing_error: "Paiement local pas encore associé ; livraison à retenter." })
      .eq("event_id", idempotencyKey);
    // 503 demande à SasPay de retenter au lieu de perdre silencieusement la confirmation.
    return json({ ok: false, error: "Paiement en cours d'association. Réessayez la livraison." }, 503);
  }

  if (eventType === "transaction.success" && data?.status === "SUCCESS") {
    const amount = Number(data.amount);
    if (!Number.isFinite(amount) || typeof data.currency !== "string") {
      return json({ ok: false, error: "Montant ou devise manquant dans l'événement" }, 400);
    }
    const { data: activation, error: activationError } = await supabase.rpc(
      "activate_subscription_from_payment",
      {
        p_saspay_payment_id: transactionId,
        p_amount: amount,
        p_currency: data.currency,
        p_event_payload: payload,
      },
    );
    if (activationError) {
      console.error("Activation abonnement refusée:", activationError.message);
      return json({ ok: false, error: "Impossible de confirmer l'abonnement" }, 500);
    }
    if (activation?.activated) {
      await reportControlCenterPayment("subscription_paid", localPayment, amount, data.currency);
      await supabase.from("saspay_webhook_events")
        .update({ processed_at: new Date().toISOString(), processing_error: null })
        .eq("event_id", idempotencyKey);
    } else {
      await supabase.from("saspay_webhook_events")
        .update({ processed_at: new Date().toISOString(), processing_error: String(activation?.reason || "Non activé") })
        .eq("event_id", idempotencyKey);
    }
    return json({ ok: true, received: true, activated: Boolean(activation?.activated) });
  }

  if (eventType === "transaction.failed" || eventType === "transaction.cancelled") {
    const { error: failedError } = await supabase.from("subscription_payments")
      .update({
        status: "FAILED",
        failure_reason: `SasPay: ${eventType}`,
        raw_event: payload,
      })
      .eq("id", localPayment.id)
      .eq("status", "PENDING");
    if (failedError) {
      console.error("Mise à jour du paiement échoué impossible:", failedError.message);
      return json({ ok: false, error: "Impossible d'enregistrer l'échec du paiement" }, 500);
    }
    if (localPayment.status === "PENDING") {
      const failedAmount = Number(data.amount ?? localPayment.amount ?? 0);
      await reportControlCenterPayment("payment_failed", localPayment, failedAmount, String(data.currency || localPayment.currency || "XAF"));
    }
    await supabase.from("saspay_webhook_events")
      .update({ processed_at: new Date().toISOString(), processing_error: null })
      .eq("event_id", idempotencyKey);
  }

  return json({ ok: true, received: true });
});
