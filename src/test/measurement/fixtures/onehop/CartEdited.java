package shop.domain;

public class Cart {
  private int items;
  private int cents;

  public int itemCount() {
    return items;
  }

  public int totalBeforeTaxCents() {
    return cents;
  }
}
