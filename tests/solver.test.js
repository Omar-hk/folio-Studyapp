import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

process.env.DATABASE_PATH = path.join(tmpdir(), `folio-solver-test-${randomUUID()}.sqlite`);
process.env.UPLOAD_DIR = path.join(tmpdir(), `folio-solver-upload-${randomUUID()}`);

const { MathInputError, evaluateMath, matchCourseProblem, parseStructuredSolverReply } = await import('../src/solver.js');

test('evaluateMath handles standard, scientific, Unicode, and implicit-mul expressions', () => {
  assert.equal(evaluateMath('(12 * 4 + 8) / 7'), 8);
  assert.equal(evaluateMath('sqrt(144) + 3^2'), 21);
  assert.equal(evaluateMath('√144 + 3^2'), 21);
  assert.equal(evaluateMath('√(16) × 2'), 8);
  assert.equal(evaluateMath('2 × 3 ÷ 1'), 6);
  assert.equal(evaluateMath('−5 + 8'), 3);
  assert.equal(evaluateMath('-2^2'), -4);
  assert.equal(evaluateMath('(-2)^2'), 4);
  assert.equal(evaluateMath('2^-3'), 0.125);
  assert.equal(evaluateMath('2^3^2'), 512);
  assert.equal(evaluateMath('2(3 + 4)'), 14);
  assert.equal(evaluateMath('(2 + 3)(4 + 1)'), 25);
  assert.equal(evaluateMath('2sqrt(9)'), 6);
  assert.equal(evaluateMath('sin(0)'), 0);
  assert.equal(evaluateMath('cos(0)'), 1);
  assert.equal(evaluateMath('sin(pi)'), 0);
  assert.equal(evaluateMath('log(100)'), 2);
  assert.equal(evaluateMath('ln(e^3)'), 3);
  assert.equal(evaluateMath('abs(-7.5)'), 7.5);
  assert.equal(evaluateMath('floor(3.9)'), 3);
  assert.equal(evaluateMath('ceil(3.1)'), 4);
  assert.equal(evaluateMath('round(3.5)'), 4);
  assert.equal(evaluateMath('1.5e2 + 50'), 200);
  assert.equal(evaluateMath('0.1 + 0.2'), 0.3);
  assert.equal(evaluateMath('What is (12 * 4 + 8) / 7?'), 8);
  assert.equal(evaluateMath('1e-12'), 1e-12);
});

test('evaluateMath returns null for natural-language/algebra questions and throws on invalid math', () => {
  assert.equal(evaluateMath('Find the derivative of x^3'), null);
  assert.equal(evaluateMath('Solve 2x + 3 = 7'), null);
  assert.equal(evaluateMath('Evaluate lim(x→0) sin(5x) / (3x)'), null);
  assert.equal(evaluateMath('Explain a proof strategy for the main concept.'), null);

  assert.throws(() => evaluateMath('1 / 0'), MathInputError);
  assert.throws(() => evaluateMath('(2 + 3'), MathInputError);
  assert.throws(() => evaluateMath('2 + 3)'), MathInputError);
  assert.throws(() => evaluateMath('sqrt(-1)'), MathInputError);
  assert.throws(() => evaluateMath('ln(0)'), MathInputError);
  assert.throws(() => evaluateMath('log(-5)'), MathInputError);
  assert.throws(() => evaluateMath('2 + * 3'), MathInputError);
});

test('matchCourseProblem matches real course problems without false-positive hijacking', () => {
  const problems = [
    { id: 'p1', title: 'Evaluate lim(x→0) sin(5x) / (3x)', prompt: "Compute the limit as x approaches 0 without L'Hôpital's rule." },
    { id: 'p2', title: 'Minimize surface area of a 1L cylinder', prompt: 'Find radius r minimizing surface area for fixed volume V = 1000 cm³.' },
    { id: 'p3', title: 'Unique root of x⁵ + x - 1 = 0', prompt: 'Prove the equation has exactly one real solution.' }
  ];

  // Unrelated questions containing common words MUST NOT match!
  assert.equal(matchCourseProblem('Find the derivative of x^3', problems), null);
  assert.equal(matchCourseProblem('Solve the quadratic equation x^2 - 4 = 0', problems), null);
  assert.equal(matchCourseProblem('Explain the chain rule', problems), null);
  assert.equal(matchCourseProblem('Explain a proof strategy for the main concept.', problems), null);

  // Exact and close matches MUST match!
  assert.equal(matchCourseProblem('Evaluate lim(x→0) sin(5x) / (3x)', problems)?.id, 'p1');
  assert.equal(matchCourseProblem('Minimize surface area of a 1L cylinder', problems)?.id, 'p2');
  assert.equal(matchCourseProblem('Find radius r minimizing surface area for fixed volume V = 1000 cm³.', problems)?.id, 'p2');
  assert.equal(matchCourseProblem('unique root of x^5 + x - 1 = 0', problems)?.id, 'p3');
});

test('parseStructuredSolverReply parses structured and freeform outputs within DB limits', () => {
  const structured = parseStructuredSolverReply('ANSWER: x = 2 or x = -2\nSTEPS:\n1. Add 4 to both sides: x^2 = 4.\n2. Take square roots: x = ±2.');
  assert.deepEqual(structured, {
    answer: 'x = 2 or x = -2',
    steps: ['Add 4 to both sides: x^2 = 4.', 'Take square roots: x = ±2.']
  });

  const inline = parseStructuredSolverReply('ANSWER: 42\nSTEPS: 1. Multiply 6 and 7.\n2. Verify.');
  assert.equal(inline.answer, '42');
  assert.deepEqual(inline.steps, ['Multiply 6 and 7.', 'Verify.']);

  const stepsFirst = parseStructuredSolverReply('STEPS:\n1. Differentiate x^3 -> 3x^2.\n2. Differentiate 5x^2 -> 10x.\nANSWER: 3x^2 + 10x');
  assert.deepEqual(stepsFirst, {
    answer: '3x^2 + 10x',
    steps: ['Differentiate x^3 -> 3x^2.', 'Differentiate 5x^2 -> 10x.']
  });

  const oversized = parseStructuredSolverReply(`ANSWER: ${'a'.repeat(5000)}\nSTEPS:\n1. ${'b'.repeat(1500)}`);
  assert.ok(oversized.answer.length <= 4000);
  assert.ok(oversized.steps[0].length <= 1000);
});
