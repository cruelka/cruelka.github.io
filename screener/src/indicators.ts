// src/indicators.ts
// Технические индикаторы для скрининга бумаг под грид-стратегию

export interface Candle {
  time: Date;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/**
 * True Range для одной свечи относительно предыдущего закрытия
 */
function trueRange(curr: Candle, prevClose: number): number {
  return Math.max(
    curr.high - curr.low,
    Math.abs(curr.high - prevClose),
    Math.abs(curr.low - prevClose)
  );
}

/**
 * Average True Range — средняя волатильность за период
 * Возвращает как абсолютное значение, так и % от текущей цены
 */
export function calculateATR(candles: Candle[], period = 14): { atr: number; atrPct: number } {
  if (candles.length < period + 1) {
    throw new Error(`Недостаточно свечей для ATR(${period}): нужно ${period + 1}, есть ${candles.length}`);
  }

  const trueRanges: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    trueRanges.push(trueRange(candles[i], candles[i - 1].close));
  }

  // Wilder's smoothing (классическое сглаживание ATR)
  let atr = trueRanges.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < trueRanges.length; i++) {
    atr = (atr * (period - 1) + trueRanges[i]) / period;
  }

  const lastClose = candles[candles.length - 1].close;
  return { atr, atrPct: (atr / lastClose) * 100 };
}

/**
 * ADX (Average Directional Index) — сила тренда, не направление.
 * Низкий ADX (<20-25) = боковик, хорошо для грид-стратегии.
 * Высокий ADX (>25) = выраженный тренд, риск для сетки.
 */
export function calculateADX(candles: Candle[], period = 14): number {
  if (candles.length < period * 2) {
    throw new Error(`Недостаточно свечей для ADX(${period}): нужно ${period * 2}, есть ${candles.length}`);
  }

  const plusDM: number[] = [];
  const minusDM: number[] = [];
  const tr: number[] = [];

  for (let i = 1; i < candles.length; i++) {
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;

    plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);
    tr.push(trueRange(candles[i], candles[i - 1].close));
  }

  const smooth = (arr: number[], period: number): number[] => {
    const result: number[] = [];
    let sum = arr.slice(0, period).reduce((a, b) => a + b, 0);
    result.push(sum);
    for (let i = period; i < arr.length; i++) {
      sum = sum - sum / period + arr[i];
      result.push(sum);
    }
    return result;
  };

  const smoothTR = smooth(tr, period);
  const smoothPlusDM = smooth(plusDM, period);
  const smoothMinusDM = smooth(minusDM, period);

  const dxValues: number[] = [];
  for (let i = 0; i < smoothTR.length; i++) {
    const plusDI = (smoothPlusDM[i] / smoothTR[i]) * 100;
    const minusDI = (smoothMinusDM[i] / smoothTR[i]) * 100;
    const dx = (Math.abs(plusDI - minusDI) / (plusDI + minusDI)) * 100;
    dxValues.push(isNaN(dx) ? 0 : dx);
  }

  // ADX = сглаженное среднее DX за period
  const adxSlice = dxValues.slice(-period);
  return adxSlice.reduce((a, b) => a + b, 0) / adxSlice.length;
}

/**
 * Средний дневной объём в рублях за последние N дней
 */
export function calculateAvgDailyVolumeRub(candles: Candle[]): number {
  const totalVolumeRub = candles.reduce((sum, c) => sum + c.volume * c.close, 0);
  return totalVolumeRub / candles.length;
}

/**
 * Спред из стакана в % от цены
 */
export function calculateSpreadPct(bestBid: number, bestAsk: number): number {
  const mid = (bestBid + bestAsk) / 2;
  return ((bestAsk - bestBid) / mid) * 100;
}

/**
 * Корреляция Пирсона между двумя рядами дневных доходностей
 */
export function calculateCorrelation(returnsA: number[], returnsB: number[]): number {
  const n = Math.min(returnsA.length, returnsB.length);
  const a = returnsA.slice(-n);
  const b = returnsB.slice(-n);

  const meanA = a.reduce((s, v) => s + v, 0) / n;
  const meanB = b.reduce((s, v) => s + v, 0) / n;

  let cov = 0, varA = 0, varB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }

  return cov / Math.sqrt(varA * varB);
}

/**
 * Дневные доходности из массива свечей (для корреляции)
 */
export function dailyReturns(candles: Candle[]): number[] {
  const returns: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    returns.push((candles[i].close - candles[i - 1].close) / candles[i - 1].close);
  }
  return returns;
}
