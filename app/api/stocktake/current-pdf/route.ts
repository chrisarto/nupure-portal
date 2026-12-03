export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { generateStocktakeOrderPdf, type StocktakeOrderPdfItem } from '@/lib/nupure-pdf';

export async function GET(request: NextRequest) {
  try {
    const inline = request.nextUrl.searchParams.get('inline') === '1';
    const admin = createAdminClient();

    const [{ data: itemsRows, error: itemsErr }, { data: emailSetting }] = await Promise.all([
      admin
        .from('nupure_stocktake_items')
        .select('*')
        .eq('active', true)
        .order('sort_order', { ascending: true })
        .order('item_name', { ascending: true }),
      admin
        .from('nupure_email_settings')
        .select('recipients')
        .eq('report_type', 'stocktake-order')
        .maybeSingle(),
    ]);

    if (itemsErr) {
      return NextResponse.json({ error: itemsErr.message }, { status: 500 });
    }

    const recipients: string[] = Array.isArray(emailSetting?.recipients)
      ? (emailSetting.recipients as Array<{ email?: string } | string>)
          .map(r => (typeof r === 'string' ? r : r.email || ''))
          .filter(Boolean)
      : ['chris@mjhygiene.com.au', 'shantelle@mjhygiene.com.au'];

    const todayStr = new Date().toISOString().slice(0, 10);
    const orderNumber = `NPO-${todayStr.replace(/-/g, '')}`;

    const items: StocktakeOrderPdfItem[] = (itemsRows ?? []).map(row => {
      const par = Number(row.par_level) || 0;
      const current = Number(row.current_stock) || 0;
      return {
        category: String(row.category || 'General Consumables'),
        item_name: String(row.item_name || ''),
        product_code: row.product_code ? String(row.product_code) : '',
        unit: String(row.unit || 'Unit'),
        par_level: par,
        current_stock: current,
        order_qty: Math.max(0, par - current),
      };
    });

    const pdfBuffer = generateStocktakeOrderPdf({
      orderNumber,
      stocktakeDate: todayStr,
      conductedBy: 'MJ Hygiene Site Team',
      urgency: 'Current Portal Order List',
      recipientEmails: recipients,
      notes: 'Baseline Par Levels and current recorded stock from portal. Write adjustments in Confirmed column or submit at nupure.tmservices.cloud/stocktake.',
      items,
    });

    const filename = `Nu-Pure-Consumables-Order-List-${todayStr}.pdf`;

    return new NextResponse(new Uint8Array(pdfBuffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
