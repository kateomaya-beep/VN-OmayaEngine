import { describe, expect, it } from 'vitest';
import { parseChoicesBlock, parseRpResponse, stripStateBlock } from '../src/ai/rpResponse';

const STATE = '<state>{"clock":{"time":"10:00"}}</state>';

describe('разбор ответа РП', () => {
  it('обычный ответ: проза отдельно, сводка отдельно', () => {
    const r = parseRpResponse(`Она вошла.\n${STATE}`);
    expect(r.prose).toBe('Она вошла.');
    expect(r.worldState?.clock?.time).toBe('10:00');
  });
  it('оборванная на полуслове сводка не попадает в прозу', () => {
    const raw = 'Она вошла.\n<state>\n{"clock":{"time":"10:';
    expect(parseRpResponse(raw).prose).toBe('Она вошла.');
    expect(stripStateBlock(raw)).toBe('Она вошла.');
  });
  it('битая сводка + добранная следом: берём добранную, вырезаем обе', () => {
    for (const bad of ['<state>{"clock": oops}</state>', '<state>{"clock":{"ti']) {
      const raw = `Она вошла.\n${bad}\n${STATE}`;
      const r = parseRpResponse(raw);
      expect(r.prose).toBe('Она вошла.');
      expect(r.worldState?.clock?.time).toBe('10:00');
      expect(stripStateBlock(raw)).toBe('Она вошла.');
    }
  });
  it('лишняя запятая в сводке её не губит', () => {
    expect(parseRpResponse('Текст.\n<state>{"clock":{"time":"10:00",},}</state>').worldState?.clock?.time).toBe('10:00');
  });
  it('слово <state> в живом тексте без JSON не срезает хвост', () => {
    expect(stripStateBlock('Тег <state> на экране погас.')).toBe('Тег <state> на экране погас.');
  });
  it('кавычки варианта снимаются только парой', () => {
    const c = parseChoicesBlock('<choices>\n1. «Уйти»\n2. «Пойдём» — сказать тихо\n3. Спросить: «Кто?»\n</choices>');
    expect(c.map((x) => x.text)).toEqual(['Уйти', '«Пойдём» — сказать тихо', 'Спросить: «Кто?»']);
  });
});
