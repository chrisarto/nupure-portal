export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { sendStocktakeOrderEmail } from '@/lib/email';
import { generateStocktakeOrderPdf } from '@/lib/nupure-pdf';

interface StocktakeOrderItemPayload {
  id: string;
  category: string;
  item_name: string;
  product_code?: string;
  unit: string;
  par_level: number;
  current_stock: number;
  order_qty: number;
}

async function storeOrderPdfSafe(
  admin: ReturnType<typeof createAdminClient>,
  orderNumber: string,
  pdfBuffer: Buffer
): Promise<void> {
  try {
    await admin.storage
      .from('documents')
      .upload(`stocktake-orders/Nu-Pure-Stocktake-Order-${orderNumber}.pdf`, pdfBuffer, {
        contentType: 'application/pdf',
        upsert: true,
      });
  } catch (err) {
    console.error('Non-fatal stocktake PDF storage upload error:', err);
  }
}

export async function GET() {
  try {
    const admin = createAdminClient();
    const [{ data: items, error: itemsErr }, { data: logs, error: logsErr }, { data: emailSetting }] =
      await Promise.all([
        admin
          .from('nupure_stocktake_items')
          .select('*')
          .eq('active', true)
          .order('sort_order', { ascending: true })
          .order('item_name', { ascending: true }),
        admin
          .from('nupure_stocktake_logs')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(100),
        admin
          .from('nupure_email_settings')
          .select('recipients')
          .eq('report_type', 'stocktake-order')
          .maybeSingle(),
      ]);

    if (itemsErr) return NextResponse.json({ error: itemsErr.message }, { status: 500 });
    if (logsErr) return NextResponse.json({ error: logsErr.message }, { status: 500 });

    const defaultRecipients: string[] = Array.isArray(emailSetting?.recipients)
      ? (emailSetting.recipients as Array<{ email?: string } | string>)
          .map(r => (typeof r === 'string' ? r : r.email || ''))
          .filter(Boolean)
      : [];

    return NextResponse.json({
      items: items ?? [],
      logs: logs ?? [],
      defaultRecipients,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    let sessionEmail: string | undefined;
    try {
      const supabase = await createClient();
      const { data: { user } } = await supabase.auth.getUser();
      sessionEmail = user?.email ?? undefined;
    } catch {
      // Do not fail tablet submissions if the 1-hour JWT cookie expired mid-shift
    }

    const body = (await request.json()) as {
      action?: string;
      log_id?: string;
      category?: string;
      item_name?: string;
      product_code?: string;
      unit?: string;
      par_level?: number;
      current_stock?: number;
      stocktake_date?: string;
      conducted_by?: string;
      urgency?: string;
      notes?: string;
      recipient_emails?: string[] | string;
      items?: StocktakeOrderItemPayload[];
    };
    const admin = createAdminClient();
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://nupure.tmservices.cloud';

    if (body.action === 'add_item') {
      const { data: item, error } = await admin
        .from('nupure_stocktake_items')
        .insert({
          category: body.category || 'General Consumables',
          item_name: body.item_name,
          product_code: body.product_code || '',
          unit: body.unit || 'Carton',
          par_level: Number(body.par_level) || 10,
          current_stock: Number(body.current_stock) || 0,
          sort_order: 99,
          active: true,
        })
        .select()
        .single();

      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      return NextResponse.json({ data: item }, { status: 201 });
    }

    if (body.action === 'resend_email') {
      if (!body.log_id) {
        return NextResponse.json({ error: 'log_id is required to resend stocktake email' }, { status: 400 });
      }
      const { data: log, error: fetchErr } = await admin
        .from('nupure_stocktake_logs')
        .select('*')
        .eq('id', body.log_id)
        .single();

      if (fetchErr || !log) {
        return NextResponse.json({ error: fetchErr?.message || 'Stocktake order not found' }, { status: 404 });
      }

      const { data: emailSetting } = await admin
        .from('nupure_email_settings')
        .select('recipients')
        .eq('report_type', 'stocktake-order')
        .maybeSingle();

      const configuredEmails: string[] = Array.isArray(emailSetting?.recipients)
        ? (emailSetting.recipients as Array<{ email?: string } | string>)
            .map(r => (typeof r === 'string' ? r : r.email || ''))
            .filter(Boolean)
        : [];

      const rowRecipients: string[] = Array.isArray(log.recipient_emails)
        ? (log.recipient_emails as string[]).map(e => String(e).trim()).filter(Boolean)
        : [];

      const resolvedRecipients =
        rowRecipients.length > 0
          ? rowRecipients
          : configuredEmails.length > 0
            ? configuredEmails
            : ['chris@mjhygiene.com.au', 'shantelle@mjhygiene.com.au'];

      const orderNumber = String(log.order_number);
      const stocktakeDate = String(log.stocktake_date);
      const conductedBy = String(log.conducted_by || 'MJ Hygiene Site Team');
      const urgency = String(log.urgency || 'Standard Weekly Order');
      const notes = log.notes ? String(log.notes) : '';
      const reportUrl = `${siteUrl}/stocktake/${log.id}`;
      const pdfUrl = `${siteUrl}/api/stocktake/${log.id}/pdf`;
      const logItems: StocktakeOrderItemPayload[] = Array.isArray(log.items)
        ? (log.items as StocktakeOrderItemPayload[])
        : [];

      const pdfBuffer = generateStocktakeOrderPdf({
        orderNumber,
        stocktakeDate,
        conductedBy,
        urgency,
        recipientEmails: resolvedRecipients,
        notes,
        items: logItems,
      });
      await storeOrderPdfSafe(admin, orderNumber, pdfBuffer);

      const emailRes = await sendStocktakeOrderEmail(resolvedRecipients, {
        orderNumber,
        stocktakeDate,
        conductedBy,
        urgency,
        notes,
        items: logItems,
        reportUrl,
        pdfUrl,
        pdfBuffer,
      });

      if (emailRes.success) {
        await admin
          .from('nupure_stocktake_logs')
          .update({
            email_sent: true,
            email_sent_at: new Date().toISOString(),
            recipient_emails: resolvedRecipients,
          })
          .eq('id', log.id);
      }

      return NextResponse.json({
        data: { ...log, email_sent: emailRes.success, recipient_emails: resolvedRecipients },
        emailSent: emailRes.success,
        emailError: emailRes.error ?? null,
        recipientsNotified: resolvedRecipients,
      });
    }

    // Submit Stocktake Check & Consumable Order
    const stocktakeDate: string = body.stocktake_date || new Date().toISOString().slice(0, 10);
    const conductedBy: string = body.conducted_by || sessionEmail || 'MJ Hygiene Site Team';
    const urgency: string = body.urgency || 'Standard Weekly Order';
    const notes: string = body.notes || '';
    const items: StocktakeOrderItemPayload[] = Array.isArray(body.items) ? body.items : [];

    // Update current_stock and par_level on each item in nupure_stocktake_items
    for (const item of items) {
      if (item.id) {
        await admin
          .from('nupure_stocktake_items')
          .update({
            par_level: Number(item.par_level) || 0,
            current_stock: Number(item.current_stock) || 0,
            updated_at: new Date().toISOString(),
          })
          .eq('id', item.id);
      }
    }

    // Gather recipient emails (from request + nupure_email_settings for stocktake-order)
    const inputEmails: string[] = Array.isArray(body.recipient_emails)
      ? body.recipient_emails
      : typeof body.recipient_emails === 'string'
        ? body.recipient_emails.split(/[,;\s]+/).filter(Boolean)
        : [];

    const { data: emailSetting } = await admin
      .from('nupure_email_settings')
      .select('recipients, send_on_submit')
      .eq('report_type', 'stocktake-order')
      .maybeSingle();

    const configuredEmails: string[] = Array.isArray(emailSetting?.recipients)
      ? (emailSetting.recipients as Array<{ email?: string } | string>)
          .map(r => (typeof r === 'string' ? r : r.email || ''))
          .filter(Boolean)
      : [];

    const mergedRecipients = [...new Set([...inputEmails, ...configuredEmails].map(e => e.trim()).filter(Boolean))];
    const allRecipients =
      mergedRecipients.length > 0
        ? mergedRecipients
        : ['chris@mjhygiene.com.au', 'shantelle@mjhygiene.com.au'];
    const orderNumber = `NPO-${stocktakeDate.replace(/-/g, '')}-${Math.floor(100 + Math.random() * 900)}`;
    const totalOrdered = items.filter(i => Number(i.order_qty) > 0).length;

    const { data: log, error: logErr } = await admin
      .from('nupure_stocktake_logs')
      .insert({
        order_number: orderNumber,
        stocktake_date: stocktakeDate,
        conducted_by: conductedBy,
        urgency,
        recipient_emails: allRecipients,
        notes,
        items,
        total_items_ordered: totalOrdered,
        email_sent: false,
      })
      .select()
      .single();

    if (logErr) {
      return NextResponse.json({ error: logErr.message }, { status: 500 });
    }

    const reportUrl = `${siteUrl}/stocktake/${log.id}`;
    const pdfUrl = `${siteUrl}/api/stocktake/${log.id}/pdf`;

    const pdfBuffer = generateStocktakeOrderPdf({
      orderNumber,
      stocktakeDate,
      conductedBy,
      urgency,
      recipientEmails: allRecipients,
      notes,
      items,
    });
    await storeOrderPdfSafe(admin, orderNumber, pdfBuffer);

    let emailSent = false;
    let emailError: string | null = null;
    if (allRecipients.length > 0 && emailSetting?.send_on_submit !== false) {
      const emailRes = await sendStocktakeOrderEmail(allRecipients, {
        orderNumber,
        stocktakeDate,
        conductedBy,
        urgency,
        notes,
        items,
        reportUrl,
        pdfUrl,
        pdfBuffer,
      });
      emailSent = emailRes.success;
      emailError = emailRes.error ?? null;
      if (emailSent) {
        await admin
          .from('nupure_stocktake_logs')
          .update({ email_sent: true, email_sent_at: new Date().toISOString() })
          .eq('id', log.id);
      }
    }

    return NextResponse.json(
      {
        data: { ...log, email_sent: emailSent },
        recipientsNotified: allRecipients,
        emailError,
      },
      { status: 201 }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('Stocktake POST error:', message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
