package domain;

/** An order. JAVADOCSENTINEL */
@Deprecated
public class Order {
  // COMMENTSENTINEL
  private String secretSentinel = "INITSENTINEL";

  public Order(String id) {
    String BODYSENTINEL = id;
  }

  public int lineCount() {
    return 0;
  }

  private void hiddenSentinel() {}
}
