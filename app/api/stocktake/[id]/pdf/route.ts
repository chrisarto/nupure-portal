export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { generateStocktakeOrderPdf, type StocktakeOrderPdfItem } from '@/lib/nupure-pdf';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const inline = request.nextUrl.searchParams.get('inline') === '1';
    const admin = createAdminClient();

    const { data, error } = await admin
      .from('nupure_stocktake_logs')
      .select('*')
      .eq('id', id)
      .single();

    if (error || !data) {
      return NextResponse.json({ error: error?.message || 'Stocktake order not found' }, { status: 404 });
    }

    const orderNumber = String(data.order_number || `NPO-${String(data.stocktake_date || '').replace(/-/g, '')}`);
    const items: StocktakeOrderPdfItem[] = Array.isArray(data.items)
      ? (data.items as StocktakeOrderPdfItem[])
      : [];

    const pdfBuffer = generateStocktakeOrderPdf({
      orderNumber,
      stocktakeDate: String(data.stocktake_date || new Date().toISOString().slice(0, 10)),
      conductedBy: String(data.conducted_by || 'MJ Hygiene Team'),
      urgency: String(data.urgency || 'Standard Weekly Order'),
      recipientEmails: Array.isArray(data.recipient_emails) ? (data.recipient_emails as string[]) : [],
      notes: data.notes ? String(data.notes) : '',
      items,
    });

    const filename = `Nu-Pure-Stocktake-Order-${orderNumber}.pdf`;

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
