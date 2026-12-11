package domain;

import domain.Audit;
import java.util.List;

public interface OrderRepository {
  List<Order> findOpen();

  Audit audit();
}
