// src/screener.ts
// Скринер кандидатов под грид-стратегию: тянет ликвидные акции MOEX,
// считает метрики, ранжирует, отсеивает по порогам, режет коррелирующие пары.

import { createSdk } from 'tinkoff-sdk-grpc-js';
import {
  Candle,
  calculateATR,
  calculateADX,
  calculateAvgDailyVolumeRub,
  calculateSpreadPct,
  calculateCorrelation,
  dailyReturns,
} from './indicators';

const sdk = createSdk(process.env.TINVEST_TOKEN!, 'egor.tbot.screener');

// ---- Пороги отбора (подбираются бэктестом, тут разумный старт) ----
const THRESHOLDS = {
  minAvgDailyVolumeRub: 100_000_000, // не мельче 100 млн ₽/день — иначе твои ордера двигают цену
  maxSpreadPct: 0.15,                // спред не должен съедать половину шага сетки (0.3%)
  minAtrPct: 0.8,                    // ниже — сетка почти не исполняется
  maxAtrPct: 4.0,                    // выше — рвёт границы, слишком дико
  maxAdx: 25,                        // выше — выраженный тренд, не боковик
  maxCorrelation: 0.7,               // выше — бумаги дублируют риск, отсеиваем одну из пары
};

interface CandidateScore {
  figi: string;
  ticker: string;
  avgDailyVolumeRub: number;
  spreadPct: number;
  atrPct: number;
  adx: number;
  score: number;
  eligible: boolean;
  rejectReason?: string;
}

/**
 * Скоринг: чем ниже ADX (боковик) и выше объём/ликвидность при разумной
 * волатильности — тем выше скор. Веса подбираются под вкус, это стартовая версия.
 */
function computeScore(m: { avgDailyVolumeRub: number; spreadPct: number; atrPct: number; adx: number }): number {
  const volumeScore = Math.min(m.avgDailyVolumeRub / 1_000_000_000, 1) * 30; // до 30 баллов, насыщение на 1 млрд
  const spreadScore = Math.max(0, (THRESHOLDS.maxSpreadPct - m.spreadPct) / THRESHOLDS.maxSpreadPct) * 20;
  const atrScore = m.atrPct >= 1.2 && m.atrPct <= 2.5 ? 30 : 15; // сладкая зона волатильности
  const adxScore = Math.max(0, (THRESHOLDS.maxAdx - m.adx) / THRESHOLDS.maxAdx) * 20; // чем ниже ADX тем лучше

  return volumeScore + spreadScore + atrScore + adxScore; // максимум 100
}

async function fetchCandles(figi: string, days = 30): Promise<Candle[]> {
  const to = new Date();
  const from = new Date(to.getTime() - days * 24 * 60 * 60 * 1000);

  const { candles } = await sdk.marketData.getCandles({
    figi,
    from,
    to,
    interval: sdk.CandleInterval.CANDLE_INTERVAL_DAY,
  });

  return candles.map((c: any) => ({
    time: new Date(c.time),
    open: quotationToNumber(c.open),
    high: quotationToNumber(c.high),
    low: quotationToNumber(c.low),
    close: quotationToNumber(c.close),
    volume: Number(c.volume),
  }));
}

// T-Invest API отдаёт цены в формате Quotation { units, nano }
function quotationToNumber(q: { units: number | string; nano: number }): number {
  return Number(q.units) + q.nano / 1e9;
}

async function fetchSpread(figi: string): Promise<number> {
  const orderBook = await sdk.marketData.getOrderBook({ figi, depth: 1 });
  const bestBid = quotationToNumber(orderBook.bids[0]?.price ?? { units: 0, nano: 0 });
  const bestAsk = quotationToNumber(orderBook.asks[0]?.price ?? { units: 0, nano: 0 });

  if (!bestBid || !bestAsk) return Infinity; // пустой стакан — сразу дисквалификация
  return calculateSpreadPct(bestBid, bestAsk);
}

/**
 * Тянем список ликвидных акций, доступных для торговли через API
 */
async function fetchTradableShares(): Promise<{ figi: string; ticker: string }[]> {
  const { instruments } = await sdk.instruments.shares({});
  return instruments
    .filter((i: any) => i.apiTradeAvailableFlag && i.currency === 'rub')
    .map((i: any) => ({ figi: i.figi, ticker: i.ticker }));
}

export async function runScreener(): Promise<CandidateScore[]> {
  const shares = await fetchTradableShares();
  console.log(`Найдено ${shares.length} акций, доступных для API-торговли (RUB)`);

  const results: CandidateScore[] = [];
  const candlesByFigi = new Map<string, Candle[]>();

  for (const { figi, ticker } of shares) {
    try {
      const candles = await fetchCandles(figi, 30);
      if (candles.length < 28) continue; // мало истории — пропускаем (недавний листинг и т.п.)
      candlesByFigi.set(figi, candles);

      const { atrPct } = calculateATR(candles, 14);
      const adx = calculateADX(candles, 14);
      const avgDailyVolumeRub = calculateAvgDailyVolumeRub(candles);
      const spreadPct = await fetchSpread(figi);

      let rejectReason: string | undefined;
      if (avgDailyVolumeRub < THRESHOLDS.minAvgDailyVolumeRub) rejectReason = 'низкий объём';
      else if (spreadPct > THRESHOLDS.maxSpreadPct) rejectReason = 'широкий спред';
      else if (atrPct < THRESHOLDS.minAtrPct) rejectReason = 'слишком тихая (низкий ATR)';
      else if (atrPct > THRESHOLDS.maxAtrPct) rejectReason = 'слишком дикая (высокий ATR)';
      else if (adx > THRESHOLDS.maxAdx) rejectReason = 'выраженный тренд (высокий ADX)';

      results.push({
        figi,
        ticker,
        avgDailyVolumeRub,
        spreadPct,
        atrPct,
        adx,
        score: computeScore({ avgDailyVolumeRub, spreadPct, atrPct, adx }),
        eligible: !rejectReason,
        rejectReason,
      });
    } catch (err: any) {
      // Тихо пропускаем бумаги без достаточной истории/данных, не роняем весь скрининг
      continue;
    }
  }

  // Отсеиваем сильно коррелирующие пары среди прошедших порог — оставляем ту, что с большим скором
  const eligible = results.filter(r => r.eligible).sort((a, b) => b.score - a.score);
  const finalSet: CandidateScore[] = [];

  for (const candidate of eligible) {
    const candidateReturns = dailyReturns(candlesByFigi.get(candidate.figi)!);
    const tooCorrelated = finalSet.some(existing => {
      const existingReturns = dailyReturns(candlesByFigi.get(existing.figi)!);
      const corr = calculateCorrelation(candidateReturns, existingReturns);
      return Math.abs(corr) > THRESHOLDS.maxCorrelation;
    });

    if (!tooCorrelated) {
      finalSet.push(candidate);
    } else {
      candidate.eligible = false;
      candidate.rejectReason = 'высокая корреляция с уже отобранной бумагой';
    }
  }

  return [...finalSet, ...results.filter(r => !finalSet.includes(r))].sort((a, b) => b.score - a.score);
}

// Запуск как standalone-скрипт
if (require.main === module) {
  runScreener()
    .then(results => {
      console.log('\n=== Кандидаты для грид-стратегии ===\n');
      for (const r of results.filter(r => r.eligible)) {
        console.log(
          `${r.ticker.padEnd(8)} score=${r.score.toFixed(1)}  ` +
          `объём=${(r.avgDailyVolumeRub / 1e6).toFixed(0)}млн₽  ` +
          `спред=${r.spreadPct.toFixed(3)}%  ATR=${r.atrPct.toFixed(2)}%  ADX=${r.adx.toFixed(1)}`
        );
      }
      console.log(`\nВсего отобрано: ${results.filter(r => r.eligible).length} из ${results.length} проверенных`);
    })
    .catch(err => {
      console.error('Ошибка скрининга:', err);
      process.exit(1);
    });
}
