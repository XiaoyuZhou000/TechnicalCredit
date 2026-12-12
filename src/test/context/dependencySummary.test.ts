import { extractSummary } from '@/context/javaParser';
import { initParser } from '@/test/context/parserSetup';

/** Card 20: a dependency summary is structure only (FR-014, FR-015, clarifications Q4 and Q5). */

beforeAll(() => {
  initParser();
});

async function linesOf(source: string): Promise<readonly string[]> {
  const result = await extractSummary(source);
  if (!result.ok) {
    throw new Error('summary failed');
  }
  return result.lines;
}

/** Sentinel words placed where only source text, never structure, could carry them. */
const SENTINELS = [
  'BODYSENTINEL',
  'INITSENTINEL',
  'COMMENTSENTINEL',
  'JAVADOCSENTINEL',
  'ARGSENTINEL',
  'PRIVATESENTINEL',
];

const ORDER = `package domain;

import java.util.List;

/** JAVADOCSENTINEL describes the type. */
@Deprecated
@Service("ARGSENTINEL")
public class Order<T extends Comparable<T>> extends Base implements Serializable, Cloneable {
  // COMMENTSENTINEL
  private String PRIVATESENTINEL = "x";
  public static final int LIMIT = 10 /* INITSENTINEL */;
  protected List<T> items = new ArrayList<>();
  int count, total;

  /** JAVADOCSENTINEL */
  public Order(String id) throws IllegalStateException {
    String BODYSENTINEL = id;
  }

  @Override
  public String toString() {
    return "BODYSENTINEL";
  }

  private void PRIVATESENTINELmethod() {}

  static <K> List<K> copy(List<K> source, int... sizes) throws java.io.IOException {
    return source;
  }

  static { int BODYSENTINEL = 1; }

  public static class Line {
    public int quantity() { return 1; }
  }
}
`;

describe('extractSummary', () => {
  it('keeps the package, the type header and the non-private members', async () => {
    expect(await linesOf(ORDER)).toEqual([
      'package domain;',
      '@Deprecated @Service public class Order<T extends Comparable<T>> extends Base implements Serializable, Cloneable',
      '  public static final int LIMIT;',
      '  protected List<T> items;',
      '  int count, total;',
      '  public Order(String id) throws IllegalStateException;',
      '  @Override public String toString();',
      '  static <K> List<K> copy(List<K> source, int... sizes) throws java.io.IOException;',
      '  public static class Line',
    ]);
  });

  it('never carries a body, initialiser, comment, Javadoc, annotation argument or private member', async () => {
    const text = (await linesOf(ORDER)).join('\n');
    for (const sentinel of SENTINELS) {
      expect(text).not.toContain(sentinel);
    }
  });

  it('has no package line when the file has no package', async () => {
    expect(await linesOf('public class A { public void run() {} }\n')).toEqual([
      'public class A',
      '  public void run();',
    ]);
  });

  it('keeps interface members without modifiers and leaves out private ones', async () => {
    const source = `package p;
public interface Repo<E> extends AutoCloseable, Iterable<E> {
  int SIZE = 3;
  E find(String id) throws NotFound;
  default void touch() { int BODYSENTINEL = 0; }
  private void PRIVATESENTINEL() {}
}
`;
    expect(await linesOf(source)).toEqual([
      'package p;',
      'public interface Repo<E> extends AutoCloseable, Iterable<E>',
      '  int SIZE;',
      '  E find(String id) throws NotFound;',
      '  default void touch();',
    ]);
  });

  it('lists enum constants by name, then the enum’s members', async () => {
    const source = `package p;
public enum Level implements Ranked {
  LOW("ARGSENTINEL"), HIGH { public int rank() { return 2; } };
  private final String PRIVATESENTINEL = "";
  public int rank() { return 1; }
}
`;
    expect(await linesOf(source)).toEqual([
      'package p;',
      'public enum Level implements Ranked',
      '  LOW, HIGH;',
      '  public int rank();',
    ]);
  });

  it('keeps record components, annotation elements and several top-level types in order', async () => {
    const source = `package p;
public record Point(int x, @Positive int y) implements Shape {
  public Point { if (x < 0) throw new IllegalArgumentException("BODYSENTINEL"); }
  public double length() { return 0; }
}
@interface Tag {
  String value() default "INITSENTINEL";
}
`;
    expect(await linesOf(source)).toEqual([
      'package p;',
      'public record Point(int x, @Positive int y) implements Shape',
      '  public Point;',
      '  public double length();',
      '@interface Tag',
      '  String value();',
    ]);
  });

  it('reports syntax errors (clarification Q5)', async () => {
    const result = await extractSummary(
      'package p;\npublic class A {\n  public void run( {\n',
    );
    expect(result).toMatchObject({ ok: true, hasSyntaxErrors: true });
  });

  it('reports a clean file as free of syntax errors', async () => {
    expect(await extractSummary(ORDER)).toMatchObject({
      ok: true,
      hasSyntaxErrors: false,
    });
  });

  it('gives identical lines for the same text', async () => {
    expect(await linesOf(ORDER)).toEqual(await linesOf(ORDER));
  });
});
