package shop;

import shop.domain.Cart;

public class Checkout {
  private final Cart cart;

  public Checkout(Cart cart) {
    this.cart = cart;
  }

  public int payableCents() {
    if (cart.itemCount() == 0) {
      return 0;
    }
    return cart.subtotalCents();
  }
}
